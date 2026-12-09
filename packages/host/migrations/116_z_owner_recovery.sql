ALTER TABLE pa_decision_answers ADD COLUMN response_id TEXT;
-- Save the original dispatch even if the mutable membership or assignment later changes.
CREATE TABLE pa_task_original_origins(
  assignment_id TEXT PRIMARY KEY REFERENCES pa_assignments(id) ON DELETE CASCADE, origin TEXT NOT NULL
);
INSERT INTO pa_task_original_origins SELECT assignment_id,origin FROM pa_assignment_origins;
CREATE TRIGGER pa_task_original_origin AFTER INSERT ON pa_assignment_origins BEGIN
  INSERT OR IGNORE INTO pa_task_original_origins VALUES(NEW.assignment_id,NEW.origin);
END;
CREATE VIEW pa_authorized_task_assignments AS
SELECT a.* FROM pa_visible_task_assignments a
LEFT JOIN pa_task_original_origins o ON o.assignment_id=a.id
LEFT JOIN pa_assignment_origins r ON r.assignment_id=a.id WHERE o.origin IS r.origin;
