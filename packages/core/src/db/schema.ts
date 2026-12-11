/**
 * 将含 BEGIN...END 触发器体的 SQL 源串拆分为单条语句。
 * naive split(';') 会把触发器体内的 INSERT 分号误判为语句边界，故按
 * BEGIN/END 嵌套深度分组：仅当深度回到 0 且该行以 ';' 结尾时切分。
 *
 * CASE 表达式里也有 END（如同步触发器用 CASE 拼集号键），必须与 BEGIN 同等计数，
 * 否则 CASE 的 END 会把触发器深度提前降为 0，导致触发器体在中间的 ';' 处被切断。
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let buf = '';
  let depth = 0;
  for (const line of sql.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('--')) continue;
    buf += (buf ? '\n' : '') + line.trimEnd();
    const begins = (t.match(/\bBEGIN\b/g) || []).length + (t.match(/\bCASE\b/g) || []).length;
    const ends = (t.match(/\bEND\b/g) || []).length;
    depth += begins - ends;
    if (depth <= 0 && t.endsWith(';')) {
      statements.push(buf.replace(/;\s*$/, ''));
      buf = '';
      depth = 0;
    }
  }
  if (buf.trim()) statements.push(buf.trim());
  return statements;
}

/**
 * 数据库建表 SQL（两端共享：移动端 expo-sqlite、桌面端 tauri-plugin-sql）
 * 注意：包含 PRAGMA 和所有表 + FTS5 虚拟表
 */
export const PRAGMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA cache_size = -20000;
  -- 强制临时表/临时库落盘。SQLite 的 temp_store 默认值取决于各平台编译宏
  -- （SQLITE_TEMP_STORE 可能是 1=FILE 也可能是 2=MEMORY），一旦为 MEMORY，
  -- 5.9M 行 GROUP BY 排序器与 VACUUM 的整份临时库会全部驻留原生堆：
  -- 实测 Android 上 Native Heap 15MB→1.5GB 后被 OOM Killer 杀死。
  -- 低端机（可用内存 <2GB）必然复现，故此处显式指定 FILE，不依赖编译默认值。
  PRAGMA temp_store = FILE;
`;

/**
 * 云同步表与触发器（P3）。
 * 单独导出：移动端迁移 67 直接引用同一段 SQL，保证 schema.ts 与迁移永不漂移。
 */
export const SYNC_SCHEMA_SQL = `
  -- ===== 云同步（会员可选功能，P3）=====
  -- 只同步用户行为数据（收藏/观看进度/线路进度/不喜欢/隐藏分类），片库永不上传。
  -- 跨端主键用 media.fingerprint（缺失回退 src:/id:），episode 用季集号。

  -- 待推送变更队列：同一 (kind, entity_key) 只保留一行，本地重复写入自动合并。
  -- media_id/episode_id 是本地行号，供 push 时按 id 现读组装 payload；
  -- op='delete' 表示该键在本地已删除（服务端写墓碑）。
  CREATE TABLE IF NOT EXISTS sync_outbox (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    kind         TEXT NOT NULL,
    entity_key   TEXT NOT NULL,
    media_id     INTEGER,
    episode_id   INTEGER,
    op           TEXT NOT NULL DEFAULT 'upsert',
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT,
    updated_at   TEXT,
    UNIQUE (kind, entity_key)
  );
  CREATE INDEX IF NOT EXISTS idx_sync_outbox_retry ON sync_outbox(next_retry_at);

  -- 每条记录已知的服务端 rev，push 时作为 baseRev，用于发现「别的设备先改了」。
  CREATE TABLE IF NOT EXISTS sync_state (
    kind       TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    rev        INTEGER NOT NULL DEFAULT 0,
    deleted    INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT,
    PRIMARY KEY (kind, entity_key)
  );

  -- 单行游标：last_pull_rev 用于增量拉取；full_push_done 标记首次「用本机初始化云端」是否已做。
  CREATE TABLE IF NOT EXISTS sync_cursor (
    id             INTEGER PRIMARY KEY CHECK (id = 1),
    last_pull_rev  INTEGER NOT NULL DEFAULT 0,
    last_push_at   TEXT,
    last_pull_at   TEXT,
    full_push_done INTEGER NOT NULL DEFAULT 0,
    last_error     TEXT
  );

  -- 未收录影片的展示信息 + 挂起待落库的进度载荷（本端采集到该片后再写入）。
  CREATE TABLE IF NOT EXISTS cloud_stub (
    media_key       TEXT PRIMARY KEY,
    title           TEXT,
    year            INTEGER,
    type            TEXT,
    poster_url      TEXT,
    pending_payload TEXT,
    updated_at      TEXT
  );

  -- 变更捕获触发器：五张行为表 × INSERT/UPDATE/DELETE。
  -- record key 规则统一为 mediaKey(sum) | episodeKey(可选) | sourceKey(可选)：
  --   mediaKey = fingerprint → src:<source_id>:<vod_id> → id:<media_id>
  --   episodeKey = s<季>e<集> → e:<episode_id>（本端无该集明细时的回退）
  --   sourceKey = watch_line_progress.source_id
  CREATE TRIGGER IF NOT EXISTS sync_favorite_ai AFTER INSERT ON favorite BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
    VALUES ('favorite',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id),
      NEW.media_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_favorite_au AFTER UPDATE ON favorite BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
    VALUES ('favorite',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id),
      NEW.media_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_favorite_ad AFTER DELETE ON favorite BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
    VALUES ('favorite',
      COALESCE((SELECT fingerprint FROM media WHERE id = OLD.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = OLD.media_id ORDER BY source_id LIMIT 1),
               'id:' || OLD.media_id),
      OLD.media_id, 'delete', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'delete', media_id = excluded.media_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_history_ai AFTER INSERT ON watch_history BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('history',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id)
      || '|' ||
      CASE WHEN NEW.episode_id IS NULL OR NEW.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = NEW.episode_id),
                         'e:' || NEW.episode_id) END,
      NEW.media_id, NEW.episode_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_history_au AFTER UPDATE ON watch_history BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('history',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id)
      || '|' ||
      CASE WHEN NEW.episode_id IS NULL OR NEW.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = NEW.episode_id),
                         'e:' || NEW.episode_id) END,
      NEW.media_id, NEW.episode_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_history_ad AFTER DELETE ON watch_history BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('history',
      COALESCE((SELECT fingerprint FROM media WHERE id = OLD.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = OLD.media_id ORDER BY source_id LIMIT 1),
               'id:' || OLD.media_id)
      || '|' ||
      CASE WHEN OLD.episode_id IS NULL OR OLD.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = OLD.episode_id),
                         'e:' || OLD.episode_id) END,
      OLD.media_id, OLD.episode_id, 'delete', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'delete', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_line_progress_ai AFTER INSERT ON watch_line_progress BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('line_progress',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id)
      || '|' ||
      CASE WHEN NEW.episode_id IS NULL OR NEW.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = NEW.episode_id),
                         'e:' || NEW.episode_id) END
      || '|' || COALESCE(NEW.source_id, ''),
      NEW.media_id, NEW.episode_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_line_progress_au AFTER UPDATE ON watch_line_progress BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('line_progress',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id)
      || '|' ||
      CASE WHEN NEW.episode_id IS NULL OR NEW.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = NEW.episode_id),
                         'e:' || NEW.episode_id) END
      || '|' || COALESCE(NEW.source_id, ''),
      NEW.media_id, NEW.episode_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_line_progress_ad AFTER DELETE ON watch_line_progress BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, episode_id, op, created_at, updated_at)
    VALUES ('line_progress',
      COALESCE((SELECT fingerprint FROM media WHERE id = OLD.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = OLD.media_id ORDER BY source_id LIMIT 1),
               'id:' || OLD.media_id)
      || '|' ||
      CASE WHEN OLD.episode_id IS NULL OR OLD.episode_id = 0 THEN '0'
           ELSE COALESCE((SELECT 's' || COALESCE(season_number, 1) || 'e' || episode_number FROM episode WHERE id = OLD.episode_id),
                         'e:' || OLD.episode_id) END
      || '|' || COALESCE(OLD.source_id, ''),
      OLD.media_id, OLD.episode_id, 'delete', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'delete', media_id = excluded.media_id, episode_id = excluded.episode_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_dislike_ai AFTER INSERT ON dislike BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
    VALUES ('dislike',
      COALESCE((SELECT fingerprint FROM media WHERE id = NEW.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = NEW.media_id ORDER BY source_id LIMIT 1),
               'id:' || NEW.media_id),
      NEW.media_id, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'upsert', media_id = excluded.media_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_dislike_ad AFTER DELETE ON dislike BEGIN
    INSERT INTO sync_outbox (kind, entity_key, media_id, op, created_at, updated_at)
    VALUES ('dislike',
      COALESCE((SELECT fingerprint FROM media WHERE id = OLD.media_id),
               (SELECT 'src:' || source_id || ':' || vod_id FROM media_source WHERE media_id = OLD.media_id ORDER BY source_id LIMIT 1),
               'id:' || OLD.media_id),
      OLD.media_id, 'delete', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET
      op = 'delete', media_id = excluded.media_id, updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_hidden_genre_ai AFTER INSERT ON hidden_genre BEGIN
    INSERT INTO sync_outbox (kind, entity_key, op, created_at, updated_at)
    VALUES ('hidden_genre', NEW.sub_type, 'upsert', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET op = 'upsert', updated_at = excluded.updated_at;
  END;

  CREATE TRIGGER IF NOT EXISTS sync_hidden_genre_ad AFTER DELETE ON hidden_genre BEGIN
    INSERT INTO sync_outbox (kind, entity_key, op, created_at, updated_at)
    VALUES ('hidden_genre', OLD.sub_type, 'delete', datetime('now'), datetime('now'))
    ON CONFLICT(kind, entity_key) DO UPDATE SET op = 'delete', updated_at = excluded.updated_at;
  END;
`;

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    original_title TEXT,
    alias TEXT,
    type TEXT NOT NULL,
    year INTEGER NOT NULL,
    area TEXT,
    genre TEXT,
    director TEXT,
    cast TEXT,
    poster_url TEXT,
    status TEXT,
    remarks TEXT,
    fingerprint TEXT UNIQUE,
    current_episodes INTEGER,
    total_episodes INTEGER,
    is_short_drama INTEGER DEFAULT 0,
    duration_check_status TEXT,
    episode_duration INTEGER,
    view_count INTEGER DEFAULT 0,
    rating REAL,
    rating_count INTEGER,
    rating_source TEXT,
    rating_updated_at TEXT,
    hidden INTEGER DEFAULT 0,
    kid_safe INTEGER,
    series_group TEXT,
    series_season INTEGER,
    source_updated_at TEXT,
    created_at TEXT,
    updated_at TEXT
  );

  -- 索引层：媒体在哪些源可以找到（vod_id 供按需详情拉取）。
  -- 采集只写 media + media_source，不再落 episode/play_source 明细。
  CREATE TABLE IF NOT EXISTS media_source (
    media_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    vod_id TEXT NOT NULL,
    updated_at TEXT,
    PRIMARY KEY (media_id, source_id),
    FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
  );

  -- 按需详情缓存登记（LRU 用）：只保留最近打开过的 N 条媒体详情。
  -- description 等详情文本仅存在于本题缓存，避免全库常驻。
  CREATE TABLE IF NOT EXISTS media_detail (
    media_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    description TEXT,
    PRIMARY KEY (media_id, source_id),
    FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS impression (
    media_id INTEGER PRIMARY KEY,
    shown_count INTEGER DEFAULT 1,
    last_shown_at TEXT
  );

  CREATE TABLE IF NOT EXISTS episode (
    id INTEGER PRIMARY KEY,
    media_id INTEGER NOT NULL,
    season_number INTEGER DEFAULT 1,
    episode_number INTEGER NOT NULL,
    title TEXT,
    duration INTEGER,
    source_id TEXT,
    FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS play_source (
    id INTEGER PRIMARY KEY,
    episode_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    source_name TEXT,
    url TEXT NOT NULL,
    quality TEXT,
    language TEXT,
    is_active INTEGER DEFAULT 1,
    fail_count INTEGER DEFAULT 0,
    last_fail_at TEXT,
    FOREIGN KEY (episode_id) REFERENCES episode(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS video_source (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    type TEXT DEFAULT 'CMS',
    is_enabled INTEGER DEFAULT 1,
    health_status TEXT,
    last_check_at TEXT,
    last_success_at TEXT,
    avg_response_time INTEGER,
    last_collected_at TEXT,
    last_incremental_collected_at TEXT,
    created_at TEXT,
    fail_count INTEGER DEFAULT 0,
    total_requests INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS favorite (
    id TEXT PRIMARY KEY,
    media_id INTEGER NOT NULL,
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS watch_history (
    id TEXT PRIMARY KEY,
    media_id INTEGER NOT NULL,
    episode_id INTEGER,
    progress INTEGER DEFAULT 0,
    duration INTEGER DEFAULT 0,
    source_id TEXT,
    play_source_id INTEGER,
    updated_at TEXT
  );

  -- 按「媒体+剧集+线路（视频源）」独立记忆的播放进度，用于切换线路后续播。
  -- episode_id 采用与 watch_history 主键相同的 '0' 哨兵约定（电影恒为 0，原 'movie' 字符串哨兵）。
  CREATE TABLE IF NOT EXISTS watch_line_progress (
    media_id INTEGER NOT NULL,
    episode_id INTEGER,
    play_source_id INTEGER,
    source_id TEXT,
    progress INTEGER DEFAULT 0,
    duration INTEGER DEFAULT 0,
    updated_at TEXT,
    PRIMARY KEY (media_id, episode_id, play_source_id)
  );

  CREATE TABLE IF NOT EXISTS search_history (
    id TEXT PRIMARY KEY,
    keyword TEXT NOT NULL UNIQUE,
    count INTEGER DEFAULT 1,
    updated_at TEXT
  );

  -- trigram 分词器（SQLite 3.34+）：支持中文子串匹配（≥3 字符），
  -- 供 searchMedia 走索引代替 LIKE 全表扫；<3 字符关键词仍由 LIKE 兜底。
  -- 实测（238k 行真实库）：只索引片名三列时 14MB，含 director/cast 时 69MB，
  -- 故演员/导演不再进 FTS，搜索时以 LIKE 兜底。
  CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
    title, alias, original_title, director, cast,
    content='media',
    content_rowid='rowid',
    tokenize='trigram'
  );

  -- FTS5 外部内容表同步触发器：media 行变化时同步 media_fts 索引行。
  -- 缺失这些触发器会导致 searchMedia 的 MATCH 查询永远返回空。
  CREATE TRIGGER IF NOT EXISTS media_ai AFTER INSERT ON media BEGIN
    INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
    VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
  END;

  CREATE TRIGGER IF NOT EXISTS media_ad AFTER DELETE ON media BEGIN
    INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
    VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
  END;

  -- 仅当 FTS 索引列（title/alias/original_title）真正变化时才同步全文索引，
  -- 避免 hidden 等非索引列更新（如按子类型隐藏）触发全表 FTS 重建导致卡顿。
  CREATE TRIGGER IF NOT EXISTS media_au AFTER UPDATE ON media WHEN
    old.title IS NOT new.title OR old.alias IS NOT new.alias OR
    old.original_title IS NOT new.original_title OR
    old.director IS NOT new.director OR old.cast IS NOT new.cast
  BEGIN
    INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
    VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
    INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
    VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
  END;

  CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    value_type TEXT DEFAULT 'string',
    remark TEXT,
    created_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS hidden_genre (
    sub_type TEXT PRIMARY KEY,
    created_at TEXT
  );

  -- 「仅显示该视频」豁免：这些 media 即使 genre 命中 hidden_genre，也不参与
  -- syncHiddenByGenres 的规则自动重隐藏（用户主动 hideMediaByGenres 仍会隐藏它们）。
  -- 采集结果提示中的「仅显示该视频」按 media_id 登记；删除 media 时级联清理。
  CREATE TABLE IF NOT EXISTS media_hidden_exempt (
    media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
    created_at TEXT
  );

  -- 「越看越懂你」用户兴趣标签画像（v2 抖音式推荐）
  CREATE TABLE IF NOT EXISTS user_interest_tag (
    tag TEXT NOT NULL,
    tag_type TEXT NOT NULL,
    strength REAL DEFAULT 0,
    sample_count INTEGER DEFAULT 0,
    updated_at TEXT,
    PRIMARY KEY (tag, tag_type)
  );

  -- 推荐候选集（v2 候选召回归一）：UI「推荐排序」的数据源。
  -- 每轮重算对候选集（行为相关 ∪ 画像命中 ∪ 探索最新，几千行）现算分并有序落库；
  -- 分类页「推荐」排序 = 候选表 JOIN media 后在候选内筛选/翻页，不再全表物化打分。
  CREATE TABLE IF NOT EXISTS recommend_candidates (
    media_id INTEGER PRIMARY KEY,
    position INTEGER,
    score INTEGER DEFAULT 0,
    genre_group TEXT
  );

  -- 用户「不感兴趣」反馈：屏蔽具体影片（打分 -10、推荐序剔除、标签画像负向）
  CREATE TABLE IF NOT EXISTS dislike (
    media_id INTEGER PRIMARY KEY,
    created_at TEXT
  );

  -- 用户兴趣标签黑名单：屏蔽具体标签（genre/director/actor/keyword），画像与匹配均跳过
  CREATE TABLE IF NOT EXISTS interest_tag_blacklist (
    tag TEXT NOT NULL,
    tag_type TEXT NOT NULL,
    created_at TEXT,
    PRIMARY KEY (tag, tag_type)
  );

  CREATE INDEX IF NOT EXISTS idx_user_interest_tag_strength ON user_interest_tag(strength);
  CREATE INDEX IF NOT EXISTS idx_recommend_candidates_position ON recommend_candidates(position);

  CREATE INDEX IF NOT EXISTS idx_episode_media_season_source ON episode(media_id, season_number, source_id);
  -- 视频源统计聚合查询（getMediaCountBySourceIdMap）的覆盖索引：
  -- COUNT(DISTINCT media_id) GROUP BY source_id 避免全表扫 + 两个 TEMP B-TREE（590 万行耗时 25s）
  CREATE INDEX IF NOT EXISTS idx_episode_source_id_media_id ON episode(source_id, media_id);
  CREATE INDEX IF NOT EXISTS idx_play_source_episode_id ON play_source(episode_id);
  CREATE INDEX IF NOT EXISTS idx_play_source_source_id ON play_source(source_id);
  -- 主键 INTEGER 化后的业务唯一键（承载 upsert ON CONFLICT）：
  -- episode 以 (media_id, season, ep, source) 为天然唯一，替代原字符串 id 的合并语义；
  -- play_source 以 (episode_id, url) 为线路幂等键（原 id 前缀即 episodeId+urlHash）。
  -- 注意：迁移（含桌面已有库与移动端 v61）必须先合并去重旧重复行再建此索引，否则会冲突失败。
  CREATE UNIQUE INDEX IF NOT EXISTS uq_episode_media_season_ep_source
    ON episode(media_id, season_number, episode_number, source_id);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_play_source_episode_id_url
    ON play_source(episode_id, url);
  -- 收藏唯一索引：一个 media 至多一条收藏记录（根因修复前并发收藏可产生同 media 多行）
  CREATE UNIQUE INDEX IF NOT EXISTS uq_favorite_media_id ON favorite(media_id);
  CREATE INDEX IF NOT EXISTS idx_watch_history_media_id ON watch_history(media_id);
  CREATE INDEX IF NOT EXISTS idx_media_type ON media(type);
  CREATE INDEX IF NOT EXISTS idx_media_type_updated_at ON media(type, updated_at);
  CREATE INDEX IF NOT EXISTS idx_media_hidden ON media(hidden);
  CREATE INDEX IF NOT EXISTS idx_media_kid_safe ON media(kid_safe);

  -- 分类页无筛选 COUNT / latest SELECT 的部分索引：
  -- 条件 (hidden IS NULL OR hidden=0) 与业务过滤完全一致，使 COUNT 变成索引内计数，
  -- 避免在 5.5GB 库上对 22 万行逐行回表判断 hidden（实测无筛选 COUNT 约 18s）。
  CREATE INDEX IF NOT EXISTS idx_media_type_updated_at_visible ON media(type, updated_at)
    WHERE (hidden IS NULL OR hidden = 0);

  -- 分类页筛选聚合查询（getYearsByType/getAreasByType/getSubTypesByType）的覆盖索引，
  -- 避免每次 DISTINCT/GROUP BY 全表扫（21 万行耗时 6-8s）
  CREATE INDEX IF NOT EXISTS idx_media_type_year ON media(type, year);
  CREATE INDEX IF NOT EXISTS idx_media_type_area ON media(type, area);
  CREATE INDEX IF NOT EXISTS idx_media_type_genre ON media(type, genre);

  -- 分类页筛选聚合查询（getYearsByType/getAreasByType/getSubTypesByType/hasShortDrama）的
  -- 可见部分覆盖索引：hidden 谓词进入索引 WHERE 子句，使 DISTINCT/GROUP BY/COUNT 仅在
  -- 可见行子集上纯索引扫描，避免逐 rowid 随机回表查 hidden（实测 5.9GB/22.6 万行库上
  -- MOVIE 侧三查询 15-27s、hasShortDrama(TV) 6-10s，走此索引后亚秒级）。
  CREATE INDEX IF NOT EXISTS idx_media_type_year_visible ON media(type, year)
    WHERE (hidden IS NULL OR hidden = 0);
  CREATE INDEX IF NOT EXISTS idx_media_type_area_visible ON media(type, area)
    WHERE (hidden IS NULL OR hidden = 0);
  CREATE INDEX IF NOT EXISTS idx_media_type_genre_visible ON media(type, genre)
    WHERE (hidden IS NULL OR hidden = 0);
  CREATE INDEX IF NOT EXISTS idx_media_is_short_drama_visible ON media(type, is_short_drama)
    WHERE (hidden IS NULL OR hidden = 0);

  -- 分类页「推荐」排序：canvas 候选表为准（recommend_candidates），
  -- media 上不再保留 personal_score 物化列与配套索引。

  -- 采集跳过判定的点查（getMediaByFingerprint），全表扫一次 10-30s
  CREATE INDEX IF NOT EXISTS idx_media_fingerprint ON media(fingerprint);

  -- 索引层点查：按源 + vod_id 反查 media（采集去重、按需详情定位）
  CREATE INDEX IF NOT EXISTS idx_media_source_source_vod ON media_source(source_id, vod_id);
  -- 按需详情 LRU 淘汰（按抓取时间取最旧）
  CREATE INDEX IF NOT EXISTS idx_media_detail_fetched_at ON media_detail(fetched_at);

  -- 推荐候选召回（v5）的「最新（explore）池」与画像命中/关键词倒排均带
  -- ORDER BY updated_at DESC LIMIT N；无该索引时对 22 万行全表临时排序实测 8.5s，
  -- 此部分索引（可见行子集）使 LIMIT 早停走纯索引反向扫描，亚毫秒级。
  CREATE INDEX IF NOT EXISTS idx_media_updated_at_visible ON media(updated_at)
    WHERE (hidden IS NULL OR hidden = 0);

  -- 推荐重算变化跟踪表：记录自上次重算以来变化的媒体ID
  CREATE TABLE IF NOT EXISTS media_change_log (
    media_id INTEGER PRIMARY KEY,
    change_type TEXT NOT NULL,
    created_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_media_change_log_created_at ON media_change_log(created_at);

  ${SYNC_SCHEMA_SQL}
`;

/**
 * 根因修复「收藏重复」的已有库升级 SQL（幂等）：
 * 1. 清理历史重复行：每个 media_id 至多保留一行（保留 created_at 最大、同 created_at 取 id 最大，
 *    近似最近一次收藏）；无重复行时 DELETE 影响 0 行。
 * 2. 删除历史普通索引 idx_favorite_media_id（SCHEMA_SQL 已改为 UNIQUE 索引 uq_favorite_media_id）。
 * 3. 建立 UNIQUE 索引 uq_favorite_media_id（若已在库则跳过）。
 * - 桌面端 initSchema() 每次启动执行；移动端以一次迁移执行。
 * - 注意：删除重复必须发生在 CREATE UNIQUE 之前，否则已有重复行的库建索引会失败。
 */
export const FAVORITE_UNIQUE_MIGRATE_SQL = `
  DELETE FROM favorite WHERE id NOT IN (
    SELECT id FROM favorite f1 WHERE NOT EXISTS (
      SELECT 1 FROM favorite f2
      WHERE f2.media_id = f1.media_id
        AND (f2.created_at > f1.created_at OR (f2.created_at = f1.created_at AND f2.id > f1.id))
    )
  );
  DROP INDEX IF EXISTS idx_favorite_media_id;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_favorite_media_id ON favorite(media_id);
`;

/**
 * 清理已废弃「多设备同步」功能在已升级设备库中残留的对象（表/触发器/索引）。
 * - 同步功能以 revert 整体移除后，SCHEMA_SQL 已不再创建这些对象；
 *   但已执行过同步迁移/启动同步逻辑的库文件里仍残留 change_log 表与 27 个触发器。
 * - 幂等（全用 DROP ... IF EXISTS），桌面端每次启动执行、移动端以一次迁移执行。
 * - 注意：仅清理同步残留的 change_log 体系；media_change_log(原有推荐机制) 与
 *   media_ai/media_au/media_ad(FTS) 触发器不在清理范围。
 */
export const DROP_SYNC_REMNANTS_SQL = `
  DROP TRIGGER IF EXISTS favorite_change_log_insert;
  DROP TRIGGER IF EXISTS favorite_change_log_update;
  DROP TRIGGER IF EXISTS favorite_change_log_delete;
  DROP TRIGGER IF EXISTS watch_history_change_log_insert;
  DROP TRIGGER IF EXISTS watch_history_change_log_update;
  DROP TRIGGER IF EXISTS watch_history_change_log_delete;
  DROP TRIGGER IF EXISTS watch_line_progress_change_log_insert;
  DROP TRIGGER IF EXISTS watch_line_progress_change_log_update;
  DROP TRIGGER IF EXISTS watch_line_progress_change_log_delete;
  DROP TRIGGER IF EXISTS hidden_genre_change_log_insert;
  DROP TRIGGER IF EXISTS hidden_genre_change_log_update;
  DROP TRIGGER IF EXISTS hidden_genre_change_log_delete;
  DROP TRIGGER IF EXISTS dislike_change_log_insert;
  DROP TRIGGER IF EXISTS dislike_change_log_update;
  DROP TRIGGER IF EXISTS dislike_change_log_delete;
  DROP TRIGGER IF EXISTS media_change_log_insert;
  DROP TRIGGER IF EXISTS media_change_log_update;
  DROP TRIGGER IF EXISTS media_change_log_delete;
  DROP TRIGGER IF EXISTS video_source_change_log_insert;
  DROP TRIGGER IF EXISTS video_source_change_log_update;
  DROP TRIGGER IF EXISTS video_source_change_log_delete;
  DROP TRIGGER IF EXISTS system_config_change_log_insert;
  DROP TRIGGER IF EXISTS system_config_change_log_update;
  DROP TRIGGER IF EXISTS system_config_change_log_delete;
  DROP TRIGGER IF EXISTS user_interest_tag_change_log_insert;
  DROP TRIGGER IF EXISTS user_interest_tag_change_log_update;
  DROP TRIGGER IF EXISTS user_interest_tag_change_log_delete;
  DROP TRIGGER IF EXISTS search_history_change_log_insert;
  DROP TRIGGER IF EXISTS search_history_change_log_update;
  DROP TRIGGER IF EXISTS search_history_change_log_delete;
  DROP INDEX IF EXISTS idx_change_log_synced;
  DROP INDEX IF EXISTS idx_change_log_table_record;
  DROP INDEX IF EXISTS idx_change_log_timestamp;
  DROP TABLE IF EXISTS change_log;
`;
