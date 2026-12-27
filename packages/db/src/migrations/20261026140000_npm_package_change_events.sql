-- Hook payload contract: mutations record the npm hook event and its change
-- object on the package row in the same UPDATE that bumps metadata_rev. The
-- change-feed trigger copies them into the change row only when
-- change_event_rev equals the new metadata_rev, so a later mutation that does
-- not set an event can never inherit a stale one.
ALTER TABLE npm_packages ADD COLUMN change_event TEXT;
ALTER TABLE npm_packages ADD COLUMN change_json TEXT;
ALTER TABLE npm_packages ADD COLUMN change_event_rev TEXT;

ALTER TABLE npm_package_changes ADD COLUMN change_event TEXT;
ALTER TABLE npm_package_changes ADD COLUMN change_json TEXT;

DROP TRIGGER npm_packages_changes_insert;

-- New packages are inserted with their first event, so the insert trigger
-- copies it under the same revision guard.
CREATE TRIGGER npm_packages_changes_insert
AFTER INSERT ON npm_packages
FOR EACH ROW
BEGIN
  INSERT INTO npm_package_changes (package_name, metadata_rev, change_event, change_json)
  VALUES (
    NEW.name,
    NEW.metadata_rev,
    CASE WHEN NEW.change_event_rev = NEW.metadata_rev THEN NEW.change_event END,
    CASE WHEN NEW.change_event_rev = NEW.metadata_rev THEN NEW.change_json END
  );
END;

DROP TRIGGER npm_packages_changes_update;

CREATE TRIGGER npm_packages_changes_update
AFTER UPDATE OF metadata_rev ON npm_packages
FOR EACH ROW
WHEN NEW.metadata_rev IS NOT OLD.metadata_rev
BEGIN
  INSERT INTO npm_package_changes (package_name, metadata_rev, change_event, change_json)
  VALUES (
    NEW.name,
    NEW.metadata_rev,
    CASE WHEN NEW.change_event_rev = NEW.metadata_rev THEN NEW.change_event END,
    CASE WHEN NEW.change_event_rev = NEW.metadata_rev THEN NEW.change_json END
  );
END;
