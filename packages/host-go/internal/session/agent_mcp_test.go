package session

import (
	"context"
	"os"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestAgentSupportsHostMCPUsesBoundHandshake(t *testing.T) {
	sup := proxy.NewSupervisor()
	defer sup.ShutdownAll(context.Background())
	m := &Manager{supervisor: sup}
	for _, tc := range []struct {
		agent, plugin, disabled string
	}{
		{"seventh", "com.zhipu.zcode", ""},
		{"eighth", "io.minimax.code", ""},
		{"other", "io.minimax.code", proxy.CapIntegrationMCPStreamHTTP},
	} {
		if _, known := m.AgentSupportsHostMCP(tc.agent, tc.plugin); known {
			t.Fatal("an offline agent borrowed another agent's handshake")
		}
		client, err := proxy.Spawn(t.Context(), proxy.SpawnSpec{
			Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
			EnvOptions: proxy.ProxyEnvOptions{PluginID: tc.plugin, PluginDataDir: t.TempDir(), ExtraOverrides: map[string]string{
				"GIAN_TEST_SESSION_PROXY": "1", "GIAN_TEST_PROXY_PLUGIN_ID": tc.plugin, "GIAN_TEST_PROXY_DISABLE_CAPS": tc.disabled,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := client.Initialize(t.Context()); err != nil {
			_ = client.Close(context.Background())
			t.Fatal(err)
		}
		sup.RegisterOrAdopt(agentSupervisorKey(tc.agent), client)
		if supported, known := m.AgentSupportsHostMCP(tc.agent, tc.plugin); !known || supported != (tc.disabled == "") {
			t.Fatalf("%s: supported=%t known=%t", tc.agent, supported, known)
		}
	}
}
