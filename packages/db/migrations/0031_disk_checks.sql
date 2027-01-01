-- The backup service also records whether the disks have room, because it is the one that sees both.
ALTER TABLE backup_runs DROP CONSTRAINT backup_runs_kind_check;
ALTER TABLE backup_runs ADD CONSTRAINT backup_runs_kind_check CHECK (kind IN ('backup', 'dump', 'restore_test', 'disk'));
