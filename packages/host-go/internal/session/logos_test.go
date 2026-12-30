package session

import (
	"bytes"
	"image/png"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Every agent on the list is served a square picture for a light and a dark
// page, by its id, and by nobody else's.
func TestProxyLogosServeBothVariants(t *testing.T) {
	m := &Manager{}
	seen := map[string]string{}
	for id := range proxyLogoFileBase {
		for _, variant := range []string{"light", "dark"} {
			rec := httptest.NewRecorder()
			m.serveProxyLogo(rec, httptest.NewRequest(http.MethodGet, "/", nil), id, variant)
			if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
				t.Fatalf("%s %s: %d %s", id, variant, rec.Code, rec.Body.String())
			}
			img, err := png.Decode(bytes.NewReader(rec.Body.Bytes()))
			if err != nil {
				t.Fatalf("%s %s: %v", id, variant, err)
			}
			if size := img.Bounds().Size(); size.X != size.Y || size.X < 48 {
				t.Errorf("%s %s is %v: a logo is drawn at up to 48 points, as a square", id, variant, size)
			}
			if other, taken := seen[rec.Header().Get("ETag")]; taken && other != id {
				t.Errorf("%s and %s have the same logo", id, other)
			}
			seen[rec.Header().Get("ETag")] = id
		}
	}
	for _, id := range []string{"io.minimax.code", "works.earendil.pi", "com.zhipu.zcode"} {
		if proxyLogoFileBase[id] == "" {
			t.Errorf("%s has no logo", id)
		}
	}
	rec := httptest.NewRecorder()
	m.serveProxyLogo(rec, httptest.NewRequest(http.MethodGet, "/", nil), "com.example.custom", "light")
	if rec.Code != http.StatusNotFound {
		t.Errorf("an unknown agent got %d", rec.Code)
	}
}
