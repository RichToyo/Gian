package connector

import "testing"

// A server whose secret is gone can be switched off and on again; every other
// change still checks that no public field reveals the secret.
func TestServerWithoutItsSecretCanBeSwitchedOff(t *testing.T) {
	svc, _, secrets := headerService(t)
	c, err := svc.CreateExternalConnectorWithSecrets(t.Context(), ExternalConnectorInput{
		ExternalConnector: ExternalConnector{ID: "lost", Name: "Lost", Transport: "streamable-http", URL: "https://lost.test/mcp", Enabled: true},
		SecretHeaders:     map[string]string{"Authorization": "fixture-lost-private"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := secrets.Delete(t.Context(), c.secretHeaderRefs["Authorization"], "Authorization"); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{false, true} {
		got, err := svc.UpdateExternalConnector(t.Context(), "lost", map[string]any{"enabled": enabled})
		if err != nil || got.Enabled != enabled || len(got.SecretHeaderKeys) != 1 {
			t.Fatalf("switch to %v: %v", enabled, err)
		}
	}
	if _, err := svc.UpdateExternalConnector(t.Context(), "lost", map[string]any{"enabled": false, "name": "Lost 2"}); err == nil {
		t.Fatal("another change must still check the secret")
	}
}
