package slackbridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"sync"
	"time"
)

type profileQueue struct {
	sync.Mutex
	pending map[string]*time.Timer
	running sync.WaitGroup
	closed  bool
}

func (q *profileQueue) close() {
	q.Lock()
	q.closed = true
	for _, t := range q.pending {
		t.Stop()
	}
	q.Unlock()
	q.running.Wait()
}

type botProfile struct {
	Name        string
	Description *string
}

// PA has private instructions, but no public description. Keep only the
// explicit public field in bridge storage. Coalesce PATCH and pa:changed
// without waiting for Slack or holding the PA writer.
func (m *Manager) NoteBotProfile(id, name string, description *string) {
	app := m.botAppByMemberOrBotID(id)
	if app == nil {
		return
	}
	cfg := app.config()
	q := &m.profiles
	q.Lock()
	defer q.Unlock()
	if q.closed {
		return
	}
	key := "bot-profile:" + cfg.BotID + ":" + cfg.SlackAppID
	p := botProfile{Name: cfg.DisplayName}
	raw, found, err := m.store.GetSyncState(key)
	if err == nil && found {
		err = json.Unmarshal([]byte(raw), &p)
	}
	if err != nil {
		m.managementResult("bot.profile", id, err)
		return
	}
	if (name == "" || p.Name == name) && description == nil {
		return
	}
	if name != "" {
		p.Name = name
	}
	if description != nil {
		p.Description = description
	}
	data, _ := json.Marshal(p)
	err = m.store.SetSyncState(key, string(data))
	if m.managementResult("bot.profile", id, err) != "" {
		return
	}
	if q.pending == nil {
		q.pending = map[string]*time.Timer{}
	}
	if t := q.pending[key]; t != nil {
		t.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(250*time.Millisecond, func() {
		q.Lock()
		if q.closed || q.pending[key] != timer {
			q.Unlock()
			return
		}
		delete(q.pending, key)
		q.running.Add(1)
		q.Unlock()
		defer q.running.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		m.managementResult("apps.manifest.update", cfg.BotID, m.updateBotProfile(ctx, app, cfg, p))
	})
	q.pending[key] = timer
}

func (m *Manager) updateBotProfile(ctx context.Context, app *botAppRuntime, cfg BotAppConfig, p botProfile) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if m.botAppByMemberOrBotID(cfg.BotID) != app {
		return nil
	}
	if !m.pairedApp(cfg) {
		return errors.New("no paired Slack app ID")
	}
	form := url.Values{"app_id": {cfg.SlackAppID}}
	var export struct {
		Manifest json.RawMessage `json:"manifest"`
	}
	if err := m.callManifestLocked(ctx, "export", form, &export); err != nil {
		return err
	}
	var manifest map[string]any
	dec := json.NewDecoder(strings.NewReader(string(export.Manifest)))
	dec.UseNumber()
	if err := dec.Decode(&manifest); err != nil || manifest == nil {
		return errors.New("invalid Slack app export")
	}
	display := object(manifest, "display_information")
	if name, _ := display["name"].(string); name == "" {
		return errors.New("incomplete Slack app export")
	}
	if p.Name != "" {
		display["name"] = sanitizeManifestAppName(p.Name, "", cfg.BotID)
		object(object(manifest, "features"), "bot_user")["display_name"] = deriveSafeASCIIBotDisplayName(p.Name, "", cfg.BotID)
	}
	if p.Description != nil {
		display["description"] = clampRunes(strings.TrimSpace(*p.Description), 140)
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	form.Set("manifest", string(data))
	if err = m.callManifestLocked(ctx, "validate", form, nil); err != nil {
		return err
	}
	return m.callManifestLocked(ctx, "update", form, nil)
}

func (m *Manager) pairedApp(cfg BotAppConfig) bool {
	id := appIDFromToken(cfg.SlackAppToken)
	return appIDPattern.MatchString(cfg.SlackAppID) && cfg.SlackAppID != appIDFromToken(m.primaryClient().appToken) && (id == "" || id == cfg.SlackAppID)
}

// DeletePairedBot is called after a successful local deletion or on explicit
// unbind. Keep the binding for a retry if Slack rejects a confirmed deletion.
func (m *Manager) DeletePairedBot(ctx context.Context, botID string, deleteApp bool) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	app := m.botAppByMemberOrBotID(botID)
	if app == nil {
		if deleteApp {
			return &NotFoundError{Message: "no paired Slack app"}
		}
		return nil
	}
	cfg := app.config()
	if deleteApp {
		if !m.pairedApp(cfg) {
			return &ValidationError{Message: "paired bot app ID required"}
		}
		if err := m.callManifestLocked(ctx, "delete", url.Values{"app_id": {cfg.SlackAppID}}, nil); err != nil {
			return err
		}
	}
	return m.deleteBotLocked(ctx, cfg.BotID)
}

func (m *Manager) BotDeleted(ctx context.Context, id string, deleteApp bool) string {
	return m.managementResult("bot.delete", id, m.DeletePairedBot(ctx, id, deleteApp))
}
