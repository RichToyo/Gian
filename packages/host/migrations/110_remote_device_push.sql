-- wire.push_v1: a paired device's push notification settings. key_b64 is the
-- device's AES-256-GCM notice key (base64url, 32 bytes) as it arrived over the
-- end-to-end encrypted relay; events_json holds the events it wants
-- ({"completed","waiting","failed"} booleans). Like the other remote tables
-- this keeps no foreign key: the row is deleted when the device is revoked.
CREATE TABLE remote_device_push (
  device_id TEXT PRIMARY KEY,
  key_b64 TEXT NOT NULL,
  key_id TEXT NOT NULL,
  events_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
