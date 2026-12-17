package im

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const maxOwnerProfileImageBytes = 5 * 1024 * 1024

type OwnerProfile struct {
	DisplayName string          `json:"display_name"`
	Look        json.RawMessage `json:"look"`
	UpdatedAt   string          `json:"updated_at,omitempty"`
	SyncState   string          `json:"sync_state,omitempty"`
	Persisted   bool            `json:"persisted"`
}

type wireUpdateProfileRequest struct {
	DisplayName string          `json:"display_name"`
	AvatarURL   *string         `json:"avatar_url,omitempty"`
	Look        json.RawMessage `json:"look_json,omitempty"`
}

func (c *CompanyClient) UpdateProfile(ctx context.Context, displayName string, look json.RawMessage) (WireMember, error) {
	var out struct {
		Member WireMember `json:"member"`
	}
	_, _, _, err := c.doJSON(ctx, http.MethodPatch, "/v1/members/me", nil, wireUpdateProfileRequest{
		DisplayName: displayName,
		Look:        look,
	}, true, "", &out)
	if err != nil {
		return WireMember{}, err
	}
	return out.Member, nil
}

func ensureOwnerProfileSchema(ctx context.Context, db *sql.DB) error {
	_, err := db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS im_owner_profile (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			display_name TEXT NOT NULL,
			look_json TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	`)
	return err
}

func defaultOwnerLook() json.RawMessage {
	return json.RawMessage(`{"kind":"letter","color":"ember"}`)
}

func normalizeOwnerProfile(displayName string, look json.RawMessage) (OwnerProfile, error) {
	displayName = strings.TrimSpace(displayName)
	if utf8.RuneCountInString(displayName) > 64 {
		return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("display_name must be at most 64 characters"))
	}
	if len(look) == 0 || string(look) == "null" {
		look = defaultOwnerLook()
	}
	var parsed struct {
		Kind    string `json:"kind"`
		Color   string `json:"color"`
		DataURL string `json:"dataUrl"`
	}
	if err := json.Unmarshal(look, &parsed); err != nil {
		return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("look must be an object"))
	}
	switch parsed.Kind {
	case "letter":
		if parsed.DataURL != "" {
			return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("letter look cannot contain image data"))
		}
	case "image":
		parts := strings.SplitN(parsed.DataURL, ",", 2)
		if len(parts) != 2 || !strings.HasPrefix(parts[0], "data:image/") || !strings.HasSuffix(parts[0], ";base64") {
			return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("image look must be a base64 image data URL"))
		}
		raw, err := base64.StdEncoding.DecodeString(parts[1])
		if err != nil || len(raw) == 0 || len(raw) > maxOwnerProfileImageBytes {
			return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("image look exceeds the 5 MiB limit or is invalid"))
		}
	default:
		return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("look kind must be letter or image"))
	}
	switch parsed.Color {
	case "ember", "rose", "plum", "ink", "azure", "teal", "moss", "citron":
	default:
		return OwnerProfile{}, NewHostError(HostErrInvalidArgument, errors.New("invalid look color"))
	}
	canonical, _ := json.Marshal(parsed)
	return OwnerProfile{DisplayName: displayName, Look: canonical}, nil
}

func (s *Store) GetOwnerProfile(ctx context.Context) (OwnerProfile, error) {
	var profile OwnerProfile
	var look string
	err := s.reader.QueryRowContext(ctx, `SELECT display_name, look_json, updated_at FROM im_owner_profile WHERE id = 1`).Scan(&profile.DisplayName, &look, &profile.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return OwnerProfile{DisplayName: "Owner", Look: defaultOwnerLook()}, nil
	}
	if err != nil {
		return OwnerProfile{}, err
	}
	profile.Look = json.RawMessage(look)
	profile.Persisted = true
	return profile, nil
}

func (s *Store) saveOwnerProfile(ctx context.Context, profile OwnerProfile) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_owner_profile (id, display_name, look_json, updated_at)
			VALUES (1, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name,
				look_json = excluded.look_json, updated_at = excluded.updated_at
		`, profile.DisplayName, string(profile.Look), profile.UpdatedAt)
		return err
	})
}

func (s *Service) GetProfile(ctx context.Context) (OwnerProfile, error) {
	profile, err := s.store.GetOwnerProfile(ctx)
	if err != nil {
		return OwnerProfile{}, NewHostError(HostErrUnavailable, err)
	}
	return profile, nil
}

func (s *Service) PutProfile(ctx context.Context, input OwnerProfile) (OwnerProfile, error) {
	profile, err := normalizeOwnerProfile(input.DisplayName, input.Look)
	if err != nil {
		return OwnerProfile{}, err
	}
	profile.UpdatedAt = s.now().Format(time.RFC3339Nano)
	profile.SyncState = "saved"
	profile.Persisted = true
	if err := s.store.saveOwnerProfile(withCompanyWriteGuard(ctx, s.closingWriteGuard()), profile); err != nil {
		return OwnerProfile{}, preserveHostError(err, HostErrUnavailable)
	}
	if err := s.store.UpsertMemberScoped(withCompanyWriteGuard(ctx, s.closingWriteGuard()), Member{
		ID: s.localOwner.ID, Locality: "local", Kind: MemberKindHuman, Status: MemberStatusActive,
		Handle: s.localOwner.Handle, DisplayName: profile.DisplayName, IsLocal: true, SyncState: SyncStateLocalOnly,
	}, ScopeLocal, ""); err != nil {
		return OwnerProfile{}, preserveHostError(err, HostErrUnavailable)
	}
	s.mu.Lock()
	s.localOwner.DisplayName = profile.DisplayName
	s.mu.Unlock()

	opCtx, _, _, _, done, remoteErr := s.trackRemoteOp(ctx)
	if remoteErr == nil {
		remoteDisplayName := profile.DisplayName
		if remoteDisplayName == "" {
			remoteDisplayName = "Owner"
		}
		member, pushErr := s.client.UpdateProfile(opCtx, remoteDisplayName, profile.Look)
		done()
		switch {
		case pushErr == nil && member.ID != "":
			profile.SyncState = "synced"
		case isRemoteEndpointUnsupported(pushErr):
			profile.SyncState = "remote_unsupported"
		default:
			profile.SyncState = "pending"
		}
	} else {
		profile.SyncState = "pending"
	}
	s.emit("profile:updated", map[string]any{"type": "profile:updated", "profile": profile})
	return profile, nil
}

func isRemoteEndpointUnsupported(err error) bool {
	var se *ServerError
	return errors.As(err, &se) && (se.Status == http.StatusNotFound || se.Status == http.StatusMethodNotAllowed || se.Status == http.StatusNotImplemented)
}

func compactJSON(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var buf bytes.Buffer
	buf.Grow(len(trimmed))
	if err := json.Compact(&buf, trimmed); err != nil {
		return nil
	}
	return json.RawMessage(buf.Bytes())
}

func parseLookObjectJSON(raw string) json.RawMessage {
	compacted := compactJSON(json.RawMessage(raw))
	if len(compacted) == 0 || compacted[0] != '{' {
		return nil
	}
	return compacted
}

func extractLookFromMetadata(metadata json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(metadata)) == 0 {
		return nil
	}
	var obj struct {
		Look json.RawMessage `json:"look"`
	}
	if err := json.Unmarshal(metadata, &obj); err != nil {
		return nil
	}
	return parseLookObjectJSON(string(obj.Look))
}

func mergeLookIntoMetadata(existing json.RawMessage, look json.RawMessage) json.RawMessage {
	compactedLook := parseLookObjectJSON(string(look))
	if len(compactedLook) == 0 {
		return compactJSON(existing)
	}
	obj := map[string]json.RawMessage{}
	if len(bytes.TrimSpace(existing)) > 0 {
		_ = json.Unmarshal(existing, &obj)
	}
	if obj == nil {
		obj = map[string]json.RawMessage{}
	}
	obj["look"] = compactedLook
	merged, err := json.Marshal(obj)
	if err != nil {
		return compactJSON(existing)
	}
	return compactJSON(merged)
}

func lookFromRemoteMember(member WireMember) json.RawMessage {
	if len(member.Metadata) == 0 {
		return nil
	}
	var metadata struct {
		Look json.RawMessage `json:"look"`
	}
	if json.Unmarshal(member.Metadata, &metadata) == nil && len(metadata.Look) > 0 {
		return metadata.Look
	}
	return nil
}

func profileFromRemoteMember(member WireMember) (OwnerProfile, error) {
	profile, err := normalizeOwnerProfile(member.DisplayName, lookFromRemoteMember(member))
	if err != nil {
		return OwnerProfile{}, err
	}
	if !member.UpdatedAt.IsZero() {
		profile.UpdatedAt = member.UpdatedAt.UTC().Format(time.RFC3339Nano)
	}
	profile.SyncState = "synced"
	profile.Persisted = true
	return profile, nil
}

func (s *Service) applyRemoteProfile(ctx context.Context, member WireMember) error {
	if member.ID == "" || member.Kind != MemberKindHuman {
		return nil
	}
	_, _, _, selfMember, _, _ := s.identitySnapshot()
	if member.ID != selfMember {
		return nil
	}
	remote, err := profileFromRemoteMember(member)
	if err != nil {
		return err
	}
	local, err := s.store.GetOwnerProfile(ctx)
	if err != nil {
		return err
	}
	if local.UpdatedAt != "" && remote.UpdatedAt != "" {
		localAt, localErr := time.Parse(time.RFC3339Nano, local.UpdatedAt)
		remoteAt, remoteErr := time.Parse(time.RFC3339Nano, remote.UpdatedAt)
		if localErr == nil && remoteErr == nil && localAt.After(remoteAt) {
			remoteDisplayName := local.DisplayName
			if remoteDisplayName == "" {
				remoteDisplayName = "Owner"
			}
			_, pushErr := s.client.UpdateProfile(ctx, remoteDisplayName, local.Look)
			if pushErr != nil && !isRemoteEndpointUnsupported(pushErr) {
				return pushErr
			}
			return nil
		}
	}
	if err := s.store.saveOwnerProfile(ctx, remote); err != nil {
		return err
	}
	s.mu.Lock()
	s.localOwner.DisplayName = remote.DisplayName
	s.mu.Unlock()
	s.emit("profile:updated", map[string]any{"type": "profile:updated", "profile": remote})
	return nil
}

func (s *Service) handleGetProfile(w http.ResponseWriter, r *http.Request) {
	profile, err := s.GetProfile(r.Context())
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, profile)
}

func (s *Service) handlePutProfile(w http.ResponseWriter, r *http.Request) {
	var input OwnerProfile
	if err := decodeStrictBody(r, 7*1024*1024, &input); err != nil {
		writeHostError(w, err)
		return
	}
	profile, err := s.PutProfile(r.Context(), input)
	if err != nil {
		writeHostError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, profile)
}

func (p OwnerProfile) String() string {
	return fmt.Sprintf("OwnerProfile{display_name:%q, updated_at:%q, sync_state:%q}", p.DisplayName, p.UpdatedAt, p.SyncState)
}
