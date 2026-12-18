// A checkpoint belongs to a session, not to the whole SQLite connection.
// Ordinary appends still use count/rowid. PRAGMA data_version covers edits
// made through other connections, where our TEMP triggers do not run.
const MAX_TRACKED_SESSIONS = 128;

export function installLayoutTracking(store) {
  const versions=new Map();
  let serial=0, tracking=false;
  store.layoutVersion=(id,contentOnly=false)=>{
    // Before the first layout there is nothing to invalidate. In particular
    // a recording-only session needs no per-row replacement lookup.
    if (!tracking) {
      // A first layout inside BEGIN/SAVEPOINT may lose its TEMP triggers on
      // rollback. Discard those provisional revisions before re-arming.
      if (!versions.size || !store.get("SELECT 1 FROM sqlite_temp_master WHERE type='trigger' AND name='layout_message_append'")) {
        versions.clear();
        installTriggers(store.db);
      }
      tracking=!store.db.isTransaction;
    }
    let entry=versions.get(id);
    if (!entry) {
      // Never reuse an evicted version, even if that session was edited while
      // it was absent. Coverage includes concurrent in-flight preparations.
      if (versions.size>=MAX_TRACKED_SESSIONS) versions.delete(versions.keys().next().value);
      entry={layout:++serial,content:serial,appends:0};
      versions.set(id,entry);
    }
    return contentOnly?entry.content:entry.layout;
  };
  store.layoutAppends=id=>versions.get(id)?.appends;
  store.db.function('layout_changed',(id,kind)=>{
    const entry=versions.get(id);
    if (entry && kind==='append') entry.appends++;
    else if (entry) {
      entry.layout=++serial;
      // Final block validation already snapshots filter flags in its range.
      if (kind==='message') entry.content=serial;
    }
    return 0;
  });
}

function installTriggers(db) {
  db.exec(`
    CREATE TEMP TRIGGER layout_message_append AFTER INSERT ON main.danmaku
      BEGIN SELECT layout_changed(NEW.session,'append'); END;
    CREATE TEMP TRIGGER layout_message_update AFTER UPDATE ON main.danmaku
      BEGIN
        SELECT layout_changed(OLD.session,'message');
        SELECT layout_changed(NEW.session,'message') WHERE NEW.session IS NOT OLD.session;
      END;
    CREATE TEMP TRIGGER layout_message_delete AFTER DELETE ON main.danmaku
      BEGIN SELECT layout_changed(OLD.session,'message'); END;
    CREATE TEMP TRIGGER layout_message_replace BEFORE INSERT ON main.danmaku
      WHEN EXISTS(SELECT 1 FROM danmaku WHERE id=NEW.id OR rowid=NEW.rowid)
      BEGIN
        SELECT layout_changed(session,'message') FROM danmaku WHERE id=NEW.id OR rowid=NEW.rowid;
        SELECT layout_changed(NEW.session,'message');
      END;
    CREATE TEMP TRIGGER layout_filter_insert AFTER INSERT ON main.danmaku_filters
      BEGIN SELECT layout_changed(session,'filter') FROM danmaku WHERE id=NEW.message; END;
    CREATE TEMP TRIGGER layout_filter_update AFTER UPDATE ON main.danmaku_filters
      BEGIN SELECT layout_changed(session,'filter') FROM danmaku WHERE id IN (OLD.message,NEW.message); END;
    CREATE TEMP TRIGGER layout_filter_delete AFTER DELETE ON main.danmaku_filters
      BEGIN SELECT layout_changed(session,'filter') FROM danmaku WHERE id=OLD.message; END;
  `);
}
