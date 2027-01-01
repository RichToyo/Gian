package systemproxy

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestStatusDisabled(t *testing.T) {
	got := StatusFrom(context.Background(), []string{"NO_PROXY=localhost,127.0.0.1"}, func(context.Context) ([]byte, error) {
		return []byte("<dictionary> {\n HTTPEnable : 0\n HTTPSEnable : 0\n SOCKSEnable : 0\n ProxyAutoConfigEnable : 0\n}\n"), nil
	})
	want := Status{
		Enabled: false,
		Source:  StatusSourceNone,
		Kinds:   StatusKinds{},
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestStatusEnvironmentOverrides(t *testing.T) {
	cases := []struct {
		name string
		env  []string
		want Status
	}{
		{
			name: "http and https explicit",
			env: []string{
				"HTTP_PROXY=http://secretuser:secretpass@proxy.internal:8080",
				"HTTPS_PROXY=https://secretuser:secretpass@proxy.internal:8080",
			},
			want: Status{
				Enabled: true,
				Source:  StatusSourceEnvironment,
				Kinds:   StatusKinds{HTTP: true, HTTPS: true},
			},
		},
		{
			name: "lowercase http and socks all_proxy",
			env: []string{
				"http_proxy=http://secretuser:secretpass@proxy.internal:8080",
				"all_proxy=socks5://socksuser:sockspass@10.99.88.77:1080",
			},
			want: Status{
				Enabled: true,
				Source:  StatusSourceEnvironment,
				Kinds:   StatusKinds{HTTP: true, SOCKS: true},
			},
		},
		{
			name: "socks only via ALL_PROXY",
			env: []string{
				"ALL_PROXY=socks5h://socksuser:sockspass@10.99.88.77:1080",
			},
			want: Status{
				Enabled: true,
				Source:  StatusSourceEnvironment,
				Kinds:   StatusKinds{SOCKS: true},
			},
		},
		{
			name: "http ALL_PROXY covers http and https",
			env: []string{
				"ALL_PROXY=http://proxy.internal:8080",
			},
			want: Status{
				Enabled: true,
				Source:  StatusSourceEnvironment,
				Kinds:   StatusKinds{HTTP: true, HTTPS: true},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			got := StatusFrom(context.Background(), tc.env, func(context.Context) ([]byte, error) {
				called = true
				return nil, nil
			})
			if called {
				t.Fatal("system discovery must not run when explicit environment proxy is configured")
			}
			if got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestStatusSystemDiscoveryAndPAC(t *testing.T) {
	rawAll := `<dictionary> {
 HTTPEnable : 1
 HTTPProxy : proxy.internal
 HTTPPort : 8080
 HTTPSEnable : 1
 HTTPSProxy : proxy.internal
 HTTPSPort : 8080
 SOCKSEnable : 1
 SOCKSProxy : 10.99.88.77
 SOCKSPort : 1080
 ProxyAutoConfigEnable : 1
 ProxyAutoConfigURLString : https://pac.corp.internal:8443/proxy.pac?token=topsecret
 ExceptionsList : <array> {
  0 : *.internal.test
  1 : localhost
 }
 __SCOPED__ : <dictionary> {
  en0 : <dictionary> {
   HTTPEnable : 1
   HTTPProxy : scoped.test
   HTTPPort : 9999
  }
 }
}`
	got := StatusFrom(context.Background(), nil, func(context.Context) ([]byte, error) {
		return []byte(rawAll), nil
	})
	want := Status{
		Enabled: true,
		Source:  StatusSourceSystem,
		Kinds:   StatusKinds{HTTP: true, HTTPS: true, SOCKS: true, PAC: true},
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}

	// PAC-only system proxy configuration.
	rawPACOnly := `<dictionary> {
 HTTPEnable : 0
 HTTPSEnable : 0
 SOCKSEnable : 0
 ProxyAutoConfigEnable : 1
 ProxyAutoConfigURLString : https://pac.corp.internal:8443/proxy.pac?token=topsecret
}`
	gotPAC := StatusFrom(context.Background(), nil, func(context.Context) ([]byte, error) {
		return []byte(rawPACOnly), nil
	})
	wantPAC := Status{
		Enabled: true,
		Source:  StatusSourceSystem,
		Kinds:   StatusKinds{PAC: true},
	}
	if gotPAC != wantPAC {
		t.Fatalf("PAC-only: got %+v, want %+v", gotPAC, wantPAC)
	}

	// Scoped-only entries must not report top-level proxy enabled.
	rawScopedOnly := `<dictionary> {
 __SCOPED__ : <dictionary> {
  en0 : <dictionary> {
   HTTPEnable : 1
   HTTPProxy : scoped.test
   HTTPPort : 9999
  }
 }
}`
	gotScoped := StatusFrom(context.Background(), nil, func(context.Context) ([]byte, error) {
		return []byte(rawScopedOnly), nil
	})
	if gotScoped != (Status{Source: StatusSourceNone}) {
		t.Fatalf("scoped-only should be none, got %+v", gotScoped)
	}
}

func TestStatusDiscoveryTimeoutErrorAndSizeLimit(t *testing.T) {
	start := time.Now()
	gotTimeout := StatusFrom(context.Background(), nil, func(ctx context.Context) ([]byte, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})
	if gotTimeout != (Status{Source: StatusSourceNone}) {
		t.Fatalf("timeout should return none, got %+v", gotTimeout)
	}
	if time.Since(start) > time.Second {
		t.Fatalf("discovery timeout was not bounded: %v", time.Since(start))
	}

	gotErr := StatusFrom(context.Background(), nil, func(context.Context) ([]byte, error) {
		return nil, errors.New("secretuser:secretpass@proxy.internal")
	})
	if gotErr != (Status{Source: StatusSourceNone}) {
		t.Fatalf("error should return none, got %+v", gotErr)
	}

	oversized := []byte(strings.Repeat("a", 65*1024))
	gotOversized := StatusFrom(context.Background(), nil, func(context.Context) ([]byte, error) {
		return oversized, nil
	})
	if gotOversized != (Status{Source: StatusSourceNone}) {
		t.Fatalf("oversized output should return none, got %+v", gotOversized)
	}
}
