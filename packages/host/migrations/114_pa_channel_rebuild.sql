-- A source replay may rotate its epoch while retaining stable roots, pending
-- destinations and owner reactions. All child keys move in one transaction.
DROP TRIGGER pa_channel_entry_identity;
CREATE TRIGGER pa_channel_entry_identity BEFORE UPDATE OF id,seq,source_key,scope,root_id,origin_id,kind,created_at
ON pa_channel_entries BEGIN SELECT RAISE(ABORT,'immutable channel entry identity'); END;
CREATE TRIGGER pa_channel_epoch_identity BEFORE UPDATE OF epoch ON pa_channel_entries
WHEN EXISTS(SELECT 1 FROM pa_channel_epochs WHERE epoch=OLD.epoch)
  OR NOT EXISTS(SELECT 1 FROM pa_channel_epochs WHERE epoch=NEW.epoch AND ready=0
    AND bot_id=json_extract(OLD.body,'$.destination.botId'))
BEGIN SELECT RAISE(ABORT,'immutable channel entry epoch'); END;
