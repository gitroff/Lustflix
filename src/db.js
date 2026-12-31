import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const normalize = text => (text ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export function mediaOf(m) {
  const caption = (m.caption ?? '').trim();
  if (!caption || (!m.video && !m.photo?.length)) return null;
  const video = m.video;
  const photo = m.photo?.at(-1);
  return { kind: video ? 'video' : 'photo', caption, key: normalize(caption),
    file: video?.file_id ?? photo.file_id, unique: video?.file_unique_id ?? photo.file_unique_id,
    duration: video?.duration ?? 0, size: video?.file_size ?? 0,
    thumb: video?.thumbnail?.file_id ?? null };
}
export function openDb(path) {
  mkdirSync(dirname(path), {recursive:true});
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources(chat TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS posts(chat TEXT NOT NULL, mid INTEGER NOT NULL, kind TEXT NOT NULL,
      caption TEXT NOT NULL, caption_key TEXT NOT NULL, file TEXT NOT NULL, uniq TEXT, duration INTEGER NOT NULL,
      size INTEGER NOT NULL, thumb TEXT, PRIMARY KEY(chat,mid));
    CREATE INDEX IF NOT EXISTS posts_pair ON posts(chat,caption_key,kind,mid);
    CREATE TABLE IF NOT EXISTS videos(id INTEGER PRIMARY KEY, chat TEXT NOT NULL, video_mid INTEGER NOT NULL,
      photo_mid INTEGER, title TEXT NOT NULL, video_file TEXT NOT NULL, photo_file TEXT NOT NULL,
      duration INTEGER NOT NULL, size INTEGER NOT NULL, uniq TEXT,
      UNIQUE(chat,video_mid), UNIQUE(chat,photo_mid));
    CREATE UNIQUE INDEX IF NOT EXISTS videos_uniq ON videos(uniq) WHERE uniq IS NOT NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS video_search USING fts5(title,content='videos',content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS vi AFTER INSERT ON videos BEGIN INSERT INTO video_search(rowid,title) VALUES(new.id,new.title); END;
    CREATE TRIGGER IF NOT EXISTS vd AFTER DELETE ON videos BEGIN INSERT INTO video_search(video_search,rowid,title) VALUES('delete',old.id,old.title); END;
    CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, chat TEXT NOT NULL, first INTEGER NOT NULL,
      last INTEGER NOT NULL, next INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'paused',
      indexed INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0, duplicates INTEGER DEFAULT 0, errors INTEGER DEFAULT 0,
      reason TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_photos(bot_id TEXT NOT NULL, chat TEXT NOT NULL, photo_mid INTEGER NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY(bot_id,chat,photo_mid));
    CREATE TABLE IF NOT EXISTS delivery_bots(bot_id TEXT PRIMARY KEY, username TEXT NOT NULL, sealed_token TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_access(user_id TEXT PRIMARY KEY, banned INTEGER NOT NULL DEFAULT 0, premium_until INTEGER NOT NULL DEFAULT 0, verified_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS force_channels(chat TEXT PRIMARY KEY, title TEXT NOT NULL, join_url TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS verification_codes(code TEXT PRIMARY KEY, user_id TEXT NOT NULL, bot_id TEXT NOT NULL, expires INTEGER NOT NULL, video_id INTEGER NOT NULL, short_url TEXT, provider_id INTEGER, access_mode TEXT NOT NULL DEFAULT 'time');
    CREATE INDEX IF NOT EXISTS verification_user ON verification_codes(user_id,bot_id,expires);
    CREATE TABLE IF NOT EXISTS shortener_providers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sealed_template TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_shortener_state(user_id TEXT PRIMARY KEY, last_provider_id INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_delivery_credits(user_id TEXT PRIMARY KEY, free_used INTEGER NOT NULL DEFAULT 0, remaining INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS delivery_usage(user_id TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,day));
  `);
  if(!db.prepare('PRAGMA table_info(verification_codes)').all().some(c=>c.name==='provider_id'))db.exec('ALTER TABLE verification_codes ADD COLUMN provider_id INTEGER');
  if(!db.prepare('PRAGMA table_info(verification_codes)').all().some(c=>c.name==='access_mode'))db.exec("ALTER TABLE verification_codes ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'time'");
  const run=(s,...a)=>db.prepare(s).run(...a);
  const get=(s,...a)=>db.prepare(s).get(...a);
  const all=(s,...a)=>db.prepare(s).all(...a);
  const setting=k=>get('SELECT value FROM settings WHERE key=?',k)?.value;
  const set=(k,v)=>run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',k,String(v));
  const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
  function ingest(chat,mid,message) {
    const p=mediaOf(message);
    if(!p)return 'skipped';
    if(!run('INSERT OR IGNORE INTO posts VALUES(?,?,?,?,?,?,?,?,?,?)',chat,mid,p.kind,p.caption,p.key,p.file,p.unique??null,p.duration,p.size,p.thumb).changes)return 'duplicates';
    // Match one-to-one within the same source and caption. If repeated captions exist, nearest unpaired message wins.
    const other=get(`SELECT p.* FROM posts p WHERE chat=? AND caption_key=? AND kind=? AND ABS(mid-?)<=6
      AND NOT EXISTS(SELECT 1 FROM videos v WHERE v.chat=p.chat AND (v.video_mid=p.mid OR v.photo_mid=p.mid))
      ORDER BY ABS(mid-?),mid LIMIT 1`,chat,p.key,p.kind==='video'?'photo':'video',mid,mid);
    if(!other)return 'pending';
    const self=get('SELECT * FROM posts WHERE chat=? AND mid=?',chat,mid);
    const [v,photo]=p.kind==='video'?[self,other]:[other,self];
    if(v.uniq && get('SELECT 1 FROM videos WHERE uniq=?',v.uniq))return 'duplicates';
    return run('INSERT OR IGNORE INTO videos(chat,video_mid,photo_mid,title,video_file,photo_file,duration,size,uniq) VALUES(?,?,?,?,?,?,?,?,?)',
      chat,v.mid,photo.mid,v.caption,v.file,photo.file,v.duration,v.size,v.uniq).changes?'indexed':'duplicates';
  }
  function search(query) {
    return (query??'').match(/[\p{L}\p{N}]+/gu)?.slice(0,12).map(x=>'"'+x+'"*').join(' AND ')??'';
  }
  function browse(query,anchor=0,direction='first') {
    const term=search(query), filter=term?' WHERE id IN (SELECT rowid FROM video_search WHERE video_search MATCH ?)':'';
    const params=term?[term]:[];
    const total=get('SELECT COUNT(*) n FROM videos'+filter,...params).n;
    const where=filter?' AND ':' WHERE ';
    let row;
    if(direction==='random'&&total)row=get('SELECT * FROM videos'+filter+' ORDER BY id DESC LIMIT 1 OFFSET ?',...params,Math.floor(Math.random()*total));
    else if(direction==='next')row=get('SELECT * FROM videos'+filter+where+'id<? ORDER BY id DESC LIMIT 1',...params,anchor);
    else if(direction==='prev')row=get('SELECT * FROM videos'+filter+where+'id>? ORDER BY id ASC LIMIT 1',...params,anchor);
    else row=get('SELECT * FROM videos'+filter+' ORDER BY id DESC LIMIT 1',...params);
    if(!row)return {total};
    const position=get('SELECT COUNT(*) n FROM videos'+filter+where+'id>=?',...params,row.id).n;
    return {row,total,position};
  }
  return {db,run,get,all,setting,set,transaction,ingest,browse};
}
