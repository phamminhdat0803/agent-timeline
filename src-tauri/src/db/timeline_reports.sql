ALTER TABLE sessions ADD COLUMN suggested_commit TEXT;

CREATE VIRTUAL TABLE event_search USING fts5(title, detail, files, tokenize='unicode61 remove_diacritics 2');

INSERT INTO event_search(rowid, title, detail, files)
SELECT e.id, replace(replace(e.title, 'Đ', 'D'), 'đ', 'd'),
       replace(replace(e.detail, 'Đ', 'D'), 'đ', 'd'),
       replace(replace((SELECT group_concat(path, ' ') FROM event_files WHERE event_id = e.id), 'Đ', 'D'), 'đ', 'd')
FROM events e;

CREATE TRIGGER event_search_insert AFTER INSERT ON events BEGIN
  INSERT INTO event_search(rowid, title, detail)
  VALUES (NEW.id, replace(replace(NEW.title, 'Đ', 'D'), 'đ', 'd'), replace(replace(NEW.detail, 'Đ', 'D'), 'đ', 'd'));
END;

CREATE TRIGGER event_search_update AFTER UPDATE OF title, detail ON events BEGIN
  UPDATE event_search SET title = replace(replace(NEW.title, 'Đ', 'D'), 'đ', 'd'),
      detail = replace(replace(NEW.detail, 'Đ', 'D'), 'đ', 'd') WHERE rowid = NEW.id;
END;

CREATE TRIGGER event_search_delete AFTER DELETE ON events BEGIN
  DELETE FROM event_search WHERE rowid = OLD.id;
END;

CREATE TRIGGER event_search_file_insert AFTER INSERT ON event_files BEGIN
  UPDATE event_search SET files = replace(replace((SELECT group_concat(path, ' ') FROM event_files WHERE event_id = NEW.event_id), 'Đ', 'D'), 'đ', 'd')
  WHERE rowid = NEW.event_id;
END;

CREATE TRIGGER event_search_file_update AFTER UPDATE OF event_id, path ON event_files BEGIN
  UPDATE event_search SET files = replace(replace((SELECT group_concat(path, ' ') FROM event_files WHERE event_id = event_search.rowid), 'Đ', 'D'), 'đ', 'd')
  WHERE rowid IN (OLD.event_id, NEW.event_id);
END;

CREATE TRIGGER event_search_file_delete AFTER DELETE ON event_files BEGIN
  UPDATE event_search SET files = replace(replace((SELECT group_concat(path, ' ') FROM event_files WHERE event_id = OLD.event_id), 'Đ', 'D'), 'đ', 'd')
  WHERE rowid = OLD.event_id;
END;
