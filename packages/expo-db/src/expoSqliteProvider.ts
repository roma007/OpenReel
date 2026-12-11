import * as SQLite from 'expo-sqlite';
import { File, Paths } from 'expo-file-system';
// 空闲空间查询属于 legacy API：新版 expo-file-system 主入口只导出 Paths/File/Directory，
// 从主入口导入 getFreeDiskStorageAsync 会在运行时抛废弃错误，导致 ensureDiskCapacity 的
// 「空间不足则拒绝迁移」保护被静默跳过（低端机尤其危险）。项目内已有同入口先例（ActivityMonitor）。
import { getFreeDiskStorageAsync } from 'expo-file-system/legacy';
import {
  PRAGMA_SQL,
  SCHEMA_SQL,
  SYNC_SCHEMA_SQL,
  DROP_SYNC_REMNANTS_SQL,
  FAVORITE_UNIQUE_MIGRATE_SQL,
  splitSqlStatements,
  MEDIA_FILE_EXTENSIONS,
  UNCATEGORIZED_GENRE,
  mediaMatchesFilters,
  rowToMedia,
  rowToEpisode,
  rowToPlaySource,
  rowToVideoSource,
  rowToFavorite,
  rowToWatchHistory,
  rowToCollectTask,
  resolveCollectTaskCutoff,
  expandSubTypes,
  extractFirstSubtypes,
  DbMaintenanceService,
  INTERRUPTED_TASK_MESSAGE,
} from '@openreel/core';
import type { DatabaseProvider } from '@openreel/core';
import type {
  Media,
  Episode,
  PlaySource,
  VideoSource,
  Favorite,
  WatchHistory,
  PaginatedResponse,
  ListParams,
  CollectTask,
} from '@openreel/core';

interface Migration {
  version: number;
  description: string;
  sql: string;
}

/** 迁移进度（百分比 + 阶段文案），供升级进度条渲染。 */
export interface MigrationProgress {
  percent: number;
  label: string;
}

/**
 * TV 端首字母索引的「首字母串计算器」。
 *
 * 由 TV 端传入（apps/tv/src/services/initials.ts 的 initialsOfMedia），
 * 对 title/alias/original_title 算首字母串；手机端/桌面端不调用，开关恒 false。
 */
export type InitialsComputer = (media: {
  title?: string | null;
  alias?: string | null;
  originalTitle?: string | null;
}) => string;

/** 磁盘空间不足导致无法升级（结构化数据供 UI 引导页展示）。 */
export class MigrationDiskError extends Error {
  readonly need: number;
  readonly free: number;
  readonly dbBytes: number;
  constructor(need: number, free: number, dbBytes: number) {
    super(`磁盘空间不足，无法完成数据库升级（需要约 ${need}，当前可用 ${free}）`);
    this.name = 'MigrationDiskError';
    this.need = need;
    this.free = free;
    this.dbBytes = dbBytes;
  }
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: 'create_initial_tables',
    sql: SCHEMA_SQL,
  },
  {
    version: 2,
    description: 'add_play_source_fail_columns',
    sql: `ALTER TABLE play_source ADD COLUMN is_active INTEGER DEFAULT 1;
          ALTER TABLE play_source ADD COLUMN fail_count INTEGER DEFAULT 0;
          ALTER TABLE play_source ADD COLUMN last_fail_at TEXT;`,
  },
  {
    version: 3,
    description: 'create_search_history_table',
    sql: `CREATE TABLE IF NOT EXISTS search_history (
            id TEXT PRIMARY KEY,
            keyword TEXT NOT NULL,
            count INTEGER DEFAULT 1,
            updated_at TEXT
          );`,
  },
  {
    version: 4,
    description: 'add_video_source_stats_columns',
    sql: `ALTER TABLE video_source ADD COLUMN fail_count INTEGER DEFAULT 0;
          ALTER TABLE video_source ADD COLUMN total_requests INTEGER DEFAULT 0;`,
  },
  {
    version: 5,
    description: 'add_video_source_health_columns',
    sql: `ALTER TABLE video_source ADD COLUMN last_success_at TEXT;
          ALTER TABLE video_source ADD COLUMN avg_response_time INTEGER;`,
  },
  {
    version: 6,
    description: 'create_collect_task_table',
    sql: `CREATE TABLE IF NOT EXISTS collect_task (
          id TEXT PRIMARY KEY,
          task_id TEXT UNIQUE NOT NULL,
          source_code TEXT NOT NULL,
          source_name TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          current_page INTEGER DEFAULT 0,
          total_pages INTEGER DEFAULT 0,
          collected_count INTEGER DEFAULT 0,
          error_message TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT
          );`,
  },
  {
    version: 7,
    description: 'add_failed_count_to_collect_task',
    sql: `ALTER TABLE collect_task ADD COLUMN failed_count INTEGER DEFAULT 0;`,
  },
  {
    version: 8,
    description: 'add_duration_check_columns_to_media',
    sql: `ALTER TABLE media ADD COLUMN duration_check_status TEXT;
          ALTER TABLE media ADD COLUMN duration_retry_at TEXT;`,
  },
  {
    version: 9,
    description: 'add_foreign_key_cascade_to_favorite_watch_history',
    sql: `PRAGMA foreign_keys = ON;`,
  },
  {
    version: 10,
    description: 'add_error_type_and_last_error_page_to_collect_task',
    sql: `ALTER TABLE collect_task ADD COLUMN error_type TEXT;
          ALTER TABLE collect_task ADD COLUMN last_error_page INTEGER;`,
  },
  {
    version: 11,
    description: 'add_hidden_column_to_media',
    sql: `ALTER TABLE media ADD COLUMN hidden INTEGER DEFAULT 0;`,
  },
  {
    version: 12,
    description: 'add_reprobe_fields_to_collect_task',
    sql: `ALTER TABLE collect_task ADD COLUMN probed_count INTEGER DEFAULT 0;
          ALTER TABLE collect_task ADD COLUMN short_drama_count INTEGER DEFAULT 0;
          ALTER TABLE collect_task ADD COLUMN long_drama_count INTEGER DEFAULT 0;`,
  },
  {
    version: 13,
    description: 'add_episode_duration_to_media',
    sql: `ALTER TABLE media ADD COLUMN episode_duration INTEGER;`,
  },
  {
    version: 14,
    description: 'add_last_collected_at_to_video_source',
    sql: `ALTER TABLE video_source ADD COLUMN last_collected_at TEXT;`,
  },
  {
    version: 15,
    description: 'add_source_id_to_episode',
    sql: `ALTER TABLE episode ADD COLUMN source_id TEXT;`,
  },
  {
    version: 16,
    description: 'add_series_group_to_media',
    sql: `ALTER TABLE media ADD COLUMN series_group TEXT;
          ALTER TABLE media ADD COLUMN series_season INTEGER;`,
  },
  {
    version: 17,
    description: 'fix_genres_with_comma_in_first_element',
    sql: `SELECT 1;`,
  },
  {
    version: 18,
    description: 'create_hidden_genre_table',
    sql: `CREATE TABLE IF NOT EXISTS hidden_genre (
            sub_type TEXT PRIMARY KEY,
            created_at TEXT
          );
          INSERT OR IGNORE INTO hidden_genre (sub_type, created_at)
          SELECT DISTINCT json_each.value, datetime('now')
          FROM media, json_each(media.genre)
          WHERE media.hidden = 1 AND json_valid(media.genre)
            AND json_each.value IS NOT NULL AND json_each.value != '';`,
  },
  {
    version: 19,
    description: 'create_collection_log_table',
    sql: `CREATE TABLE IF NOT EXISTS collection_log (
            id TEXT PRIMARY KEY,
            timestamp TEXT NOT NULL,
            level TEXT NOT NULL,
            message TEXT NOT NULL,
            task_id TEXT,
            source_code TEXT,
            source_name TEXT,
            details TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_collection_log_ts ON collection_log(timestamp);
          CREATE INDEX IF NOT EXISTS idx_collection_log_task ON collection_log(task_id);`,
  },
  {
    version: 20,
    description: 'add_last_incremental_collected_at_to_video_source',
    sql: `ALTER TABLE video_source ADD COLUMN last_incremental_collected_at TEXT;`,
  },
  {
    version: 21,
    description: 'add_episode_media_season_source_index',
    sql: `CREATE INDEX IF NOT EXISTS idx_episode_media_season_source ON episode(media_id, season_number, source_id);`,
  },
  {
    version: 22,
    description: 'guard_media_au_trigger_to_skip_non_fts_updates',
    sql: `DROP TRIGGER IF EXISTS media_au;
          CREATE TRIGGER media_au AFTER UPDATE ON media WHEN
            old.title IS NOT new.title OR old.alias IS NOT new.alias OR
            old.original_title IS NOT new.original_title OR
            old.director IS NOT new.director OR old.cast IS NOT new.cast
          BEGIN
            INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
            VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
            INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
            VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
          END;`,
  },
  {
    version: 23,
    description: 'add_rating_columns_to_media',
    sql: `ALTER TABLE media ADD COLUMN rating REAL;
          ALTER TABLE media ADD COLUMN rating_count INTEGER;
          ALTER TABLE media ADD COLUMN rating_source TEXT;
          ALTER TABLE media ADD COLUMN rating_updated_at TEXT;`,
  },
  {
    version: 24,
    description: 'clear_cms_rating_fallback',
    sql: `UPDATE media SET rating = NULL, rating_count = NULL, rating_source = NULL, rating_updated_at = NULL WHERE rating_source = 'CMS';`,
  },
  {
    version: 25,
    description: 'add_personal_score_to_media',
    sql: `ALTER TABLE media ADD COLUMN personal_score INTEGER DEFAULT 0;`,
  },
  {
    version: 26,
    description: 'create_impression_table',
    sql: `CREATE TABLE IF NOT EXISTS impression (
      media_id TEXT PRIMARY KEY,
      shown_count INTEGER DEFAULT 1,
      first_shown_at TEXT,
      last_shown_at TEXT
    );`,
  },
  {
    version: 27,
    description: 'create_user_interest_tag_table',
    sql: `CREATE TABLE IF NOT EXISTS user_interest_tag (
            tag TEXT NOT NULL,
            tag_type TEXT NOT NULL,
            strength REAL DEFAULT 0,
            sample_count INTEGER DEFAULT 0,
            updated_at TEXT,
            PRIMARY KEY (tag, tag_type)
          );
          CREATE INDEX IF NOT EXISTS idx_user_interest_tag_strength ON user_interest_tag(strength);`,
  },
  {
    version: 28,
    description: 'create_recommend_snapshot_table',
    sql: `CREATE TABLE IF NOT EXISTS recommend_snapshot (
            media_id TEXT PRIMARY KEY,
            position INTEGER,
            score INTEGER DEFAULT 0,
            genre_group TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_recommend_snapshot_position ON recommend_snapshot(position);`,
  },
  {
    version: 29,
    description: 'create_media_personal_score_index',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_personal_score ON media(personal_score, updated_at);`,
  },
  {
    version: 30,
    description: 'create_dislike_and_interest_tag_blacklist_tables',
    sql: `CREATE TABLE IF NOT EXISTS dislike (
      media_id TEXT PRIMARY KEY,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS interest_tag_blacklist (
      tag TEXT NOT NULL,
      tag_type TEXT NOT NULL,
      created_at TEXT,
      PRIMARY KEY (tag, tag_type)
    );`,
  },
  {
    version: 31,
    description: 'add_watch_history_source_and_play_source_columns',
    sql: `ALTER TABLE watch_history ADD COLUMN source_id TEXT;
          ALTER TABLE watch_history ADD COLUMN play_source_id TEXT;`,
  },
  {
    version: 32,
    description: 'create_media_change_log_table',
    sql: `CREATE TABLE IF NOT EXISTS media_change_log (
      media_id TEXT PRIMARY KEY,
      change_type TEXT NOT NULL,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_media_change_log_created_at ON media_change_log(created_at);`,
  },
  {
    version: 33,
    description: 'create_watch_line_progress_table',
    sql: `CREATE TABLE IF NOT EXISTS watch_line_progress (
      media_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      play_source_id TEXT NOT NULL,
      source_id TEXT,
      progress INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0,
      updated_at TEXT,
      PRIMARY KEY (media_id, episode_id, play_source_id)
    );`,
  },
  {
    version: 37,
    description: 'drop_sync_change_log_remnants',
    sql: `DROP TRIGGER IF EXISTS favorite_change_log_insert;
          DROP TRIGGER IF EXISTS favorite_change_log_update;
          DROP TRIGGER IF EXISTS favorite_change_log_delete;
          DROP TRIGGER IF EXISTS watch_history_change_log_insert;
          DROP TRIGGER IF EXISTS watch_history_change_log_update;
          DROP TRIGGER IF EXISTS watch_history_change_log_delete;
          DROP TRIGGER IF EXISTS watch_line_progress_change_log_insert;
          DROP TRIGGER IF EXISTS watch_line_progress_change_log_update;
          DROP TRIGGER IF EXISTS watch_line_progress_change_log_delete;
          DROP TRIGGER IF EXISTS search_history_change_log_insert;
          DROP TRIGGER IF EXISTS search_history_change_log_update;
          DROP TRIGGER IF EXISTS search_history_change_log_delete;
          DROP TRIGGER IF EXISTS hidden_genre_change_log_insert;
          DROP TRIGGER IF EXISTS hidden_genre_change_log_update;
          DROP TRIGGER IF EXISTS hidden_genre_change_log_delete;
          DROP TRIGGER IF EXISTS dislike_change_log_insert;
          DROP TRIGGER IF EXISTS dislike_change_log_update;
          DROP TRIGGER IF EXISTS dislike_change_log_delete;
          DROP TRIGGER IF EXISTS system_config_change_log_insert;
          DROP TRIGGER IF EXISTS system_config_change_log_update;
          DROP TRIGGER IF EXISTS system_config_change_log_delete;
          DROP TRIGGER IF EXISTS user_interest_tag_change_log_insert;
          DROP TRIGGER IF EXISTS user_interest_tag_change_log_update;
          DROP TRIGGER IF EXISTS user_interest_tag_change_log_delete;
          DROP INDEX IF EXISTS idx_change_log_synced;
          DROP INDEX IF EXISTS idx_change_log_timestamp;
          DROP INDEX IF EXISTS idx_change_log_table_record;
          DROP TABLE IF EXISTS change_log;
          DELETE FROM migrations WHERE version IN (34, 35, 36);`,
  },
  {
    // 版本号取 39（> 曾被同步功能占用的 38），确保已执行过迁移 38 的库也会重跑本清理。
    version: 39,
    description: 'drop_sync_remnants_after_revert',
    sql: DROP_SYNC_REMNANTS_SQL,
  },
  {
    version: 40,
    description: 'drop_rate_limit_column_from_video_source',
    sql: `
      PRAGMA foreign_keys=OFF;
      CREATE TABLE video_source_new (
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
      INSERT INTO video_source_new (id, code, name, base_url, type, is_enabled, health_status, last_check_at, last_success_at, avg_response_time, last_collected_at, last_incremental_collected_at, created_at, fail_count, total_requests)
        SELECT id, code, name, base_url, type, is_enabled, health_status, last_check_at, last_success_at, avg_response_time, last_collected_at, last_incremental_collected_at, created_at, fail_count, total_requests FROM video_source;
      DROP TABLE video_source;
      ALTER TABLE video_source_new RENAME TO video_source;
      PRAGMA foreign_keys=ON;
    `,
  },
  {
    version: 41,
    description: 'add_failed_items_to_collect_task',
    sql: `ALTER TABLE collect_task ADD COLUMN failed_items TEXT;`,
  },
  {
    version: 42,
    description: 'add_source_updated_at_to_media',
    sql: `ALTER TABLE media ADD COLUMN source_updated_at TEXT;`,
  },
  {
    version: 43,
    description: 'add_vod_id_to_media',
    sql: `ALTER TABLE media ADD COLUMN vod_id TEXT;`,
  },
  {
    version: 44,
    description: 'add_media_filter_covering_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_type_year ON media(type, year);
          CREATE INDEX IF NOT EXISTS idx_media_type_area ON media(type, area);
          CREATE INDEX IF NOT EXISTS idx_media_type_genre ON media(type, genre);`,
  },
  {
    version: 45,
    description: 'add_media_fingerprint_vod_id_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_fingerprint ON media(fingerprint);
          CREATE INDEX IF NOT EXISTS idx_media_vod_id ON media(vod_id);`,
  },
  {
    version: 46,
    description: 'add_failed_pages_to_collect_task',
    sql: `ALTER TABLE collect_task ADD COLUMN failed_pages TEXT;`,
  },
  {
    version: 47,
    description: 'drop_redundant_episode_play_source_indexes',
    sql: `DROP INDEX IF EXISTS idx_episode_media_id;
          DROP INDEX IF EXISTS idx_episode_source_id;
          DROP INDEX IF EXISTS idx_play_source_source_id_episode_id;`,
  },
  {
    version: 48,
    description: 'add_episode_source_id_media_id_covering_index',
    sql: `CREATE INDEX IF NOT EXISTS idx_episode_source_id_media_id ON episode(source_id, media_id);`,
  },
  {
    version: 49,
    description: 'add_play_source_language_column',
    sql: `ALTER TABLE play_source ADD COLUMN language TEXT;`,
  },
  {
    version: 50,
    // 顺序铁律：必须先 DROP 虚拟表 media_fts，再 DROP 阴影表；反序会留下「孤儿虚拟表」，
    // 之后任何语句都报 vtable constructor failed: media_fts（SQLITE_CORRUPT_VTAB，桌面端实测 code 267）。
    description: 'rebuild_media_fts_with_trigram_tokenizer',
    sql: `DROP TRIGGER IF EXISTS media_ai;
          DROP TRIGGER IF EXISTS media_ad;
          DROP TRIGGER IF EXISTS media_au;
          DROP TABLE IF EXISTS media_fts;
          DROP TABLE IF EXISTS media_fts_data;
          DROP TABLE IF EXISTS media_fts_idx;
          DROP TABLE IF EXISTS media_fts_content;
          DROP TABLE IF EXISTS media_fts_docsize;
          DROP TABLE IF EXISTS media_fts_config;
          CREATE VIRTUAL TABLE media_fts USING fts5(
            title, alias, original_title, director, cast,
            content='media',
            content_rowid='rowid',
            tokenize='trigram'
          );
          CREATE TRIGGER media_ai AFTER INSERT ON media BEGIN
            INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
            VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
          END;
          CREATE TRIGGER media_ad AFTER DELETE ON media BEGIN
            INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
            VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
          END;
          CREATE TRIGGER media_au AFTER UPDATE ON media WHEN
            old.title IS NOT new.title OR old.alias IS NOT new.alias OR
            old.original_title IS NOT new.original_title OR
            old.director IS NOT new.director OR old.cast IS NOT new.cast
          BEGIN
            INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
            VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
            INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
            VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
          END;
          INSERT INTO media_fts(media_fts) VALUES('rebuild');`,
  },
  {
    version: 51,
    description: 'add_media_type_updated_at_visible_partial_index',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_type_updated_at_visible ON media(type, updated_at)
          WHERE (hidden IS NULL OR hidden = 0);`,
  },
  {
    version: 52,
    description: 'add_media_filter_visible_partial_covering_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_type_year_visible ON media(type, year)
          WHERE (hidden IS NULL OR hidden = 0);
          CREATE INDEX IF NOT EXISTS idx_media_type_area_visible ON media(type, area)
          WHERE (hidden IS NULL OR hidden = 0);
          CREATE INDEX IF NOT EXISTS idx_media_type_genre_visible ON media(type, genre)
          WHERE (hidden IS NULL OR hidden = 0);
          CREATE INDEX IF NOT EXISTS idx_media_is_short_drama_visible ON media(type, is_short_drama)
          WHERE (hidden IS NULL OR hidden = 0);`,
  },
  {
    version: 53,
    description: 'add_media_kid_safe_column_and_index',
    sql: `ALTER TABLE media ADD COLUMN kid_safe INTEGER;
          CREATE INDEX IF NOT EXISTS idx_media_kid_safe ON media(kid_safe);`,
  },
  {
    version: 54,
    description: 'add_recommend_sort_personal_score_visible_partial_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_type_personal_score_visible
          ON media(type, personal_score DESC, updated_at DESC)
          WHERE (hidden IS NULL OR hidden = 0);
          CREATE INDEX IF NOT EXISTS idx_media_personal_score_visible
          ON media(personal_score DESC, updated_at DESC)
          WHERE (hidden IS NULL OR hidden = 0);`,
  },
  {
    version: 55,
    description: 'create_recommend_candidates_table',
    sql: `CREATE TABLE IF NOT EXISTS recommend_candidates (
            media_id TEXT PRIMARY KEY,
            position INTEGER,
            score INTEGER DEFAULT 0,
            genre_group TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_recommend_candidates_position ON recommend_candidates(position);`,
  },
  {
    version: 56,
    description: 'add_media_updated_at_visible_partial_index',
    sql: `CREATE INDEX IF NOT EXISTS idx_media_updated_at_visible ON media(updated_at)
          WHERE (hidden IS NULL OR hidden = 0);`,
  },
  {
    version: 57,
    description: 'deduplicate_favorite_rows_and_make_media_unique',
    sql: FAVORITE_UNIQUE_MIGRATE_SQL,
  },
  {
    version: 58,
    description: 'drop_reanimated_plain_favorite_index',
    sql: `DROP INDEX IF EXISTS idx_favorite_media_id;`,
  },
  {
    version: 59,
    description: 'drop_collection_log_table',
    sql: `DROP TABLE IF EXISTS collection_log;`,
  },
  {
    version: 60,
    description: 'drop_recommend_snapshot_table',
    sql: `DROP TABLE IF EXISTS recommend_snapshot;`,
  },
  {
    version: 61,
    description: 'pk_integer_refactor',
    // 实际迁移为多语句重建流程（590 万行级、需回读校验），由 init() 在 runMigrations 之后
    // 调用 migratePkToInteger() 以代码执行。触发与否由 init() 在 runMigrations 之前采集的
    // 逐表状态判定（detectPkRebuildState）驱动：全新库跳过、老库完整重建、
    // 部分完成态抛错中止、已完成则只补收尾。v61 仅作为结构升级已发生的版本标记。
    sql: `SELECT 1;`,
  },
  {
    version: 62,
    description: 'search_history_keyword_unique',
    // 修复搜索历史重复：keyword 原无唯一约束，addSearchHistory 的 SELECT→INSERT 竞态可产生
    // 多条同关键词记录（曾有「两个李乃文」）。重建表加 UNIQUE(keyword) 并清洗存量重复
    // （count 取合并、updated_at 取最新）。
    sql: `
      CREATE TABLE search_history_new (
        id TEXT PRIMARY KEY,
        keyword TEXT NOT NULL UNIQUE,
        count INTEGER DEFAULT 1,
        updated_at TEXT
      );
      INSERT INTO search_history_new (id, keyword, count, updated_at)
        SELECT MIN(id), keyword, SUM(count), MAX(updated_at)
        FROM search_history
        GROUP BY keyword;
      DROP TABLE search_history;
      ALTER TABLE search_history_new RENAME TO search_history;
    `,
  },
  {
    version: 63,
    description: 'create_media_hidden_exempt_table',
    // 「仅显示该视频」长期豁免：采集结果里选择“仅显示该视频”时按 media_id 登记，
    // syncHiddenByGenres 规则重扫跳过这些行；删除 media 时由外键级联清理。
    sql: `
      CREATE TABLE IF NOT EXISTS media_hidden_exempt (
        media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
        created_at TEXT
      );
    `,
  },
  {
    version: 64,
    description: 'index_first_library_slim_and_on_demand_detail',
    // 索引优先改造（与桌面端 migrateSlimLibrary 等价）：
    //  1. 新建 media_source（媒体↔源↔vod_id）与 media_detail（按需详情缓存登记）；
    //  2. 用 episode.source_id + media.vod_id 回填 media_source（保住已有片库的按需播放能力）；
    //  3. 直接 DROP 掉 episode / play_source（旧播放地址全部转按需，DROP 是 O(1)，不产生巨量 WAL）；
    //  4. 重建 media 瘦身表（去掉 description/backdrop_url/personal_score/vod_id），保留原 id；
    //  5. 重建 media_fts（只索引片名三列）+ 触发器，并 rebuild。
    // 说明：迁移逐条执行且失败不阻断；PRAGMA foreign_keys 只能在事务外生效（此处正是逐条）。
    sql: `
      CREATE TABLE IF NOT EXISTS media_source (
        media_id INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        vod_id TEXT NOT NULL,
        updated_at TEXT,
        PRIMARY KEY (media_id, source_id),
        FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS media_detail (
        media_id INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        description TEXT,
        PRIMARY KEY (media_id, source_id),
        FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_media_source_source_vod ON media_source(source_id, vod_id);
      CREATE INDEX IF NOT EXISTS idx_media_detail_fetched_at ON media_detail(fetched_at);
      INSERT OR IGNORE INTO media_source (media_id, source_id, vod_id, updated_at)
        SELECT m.id, s.source_id, m.vod_id, m.source_updated_at
          FROM media m
          JOIN (SELECT media_id, MIN(source_id) AS source_id
                  FROM episode
                 WHERE source_id IS NOT NULL
                 GROUP BY media_id
                HAVING COUNT(DISTINCT source_id) = 1) s ON s.media_id = m.id
         WHERE m.vod_id IS NOT NULL AND m.vod_id <> '';
      INSERT OR IGNORE INTO media_source (media_id, source_id, vod_id, updated_at)
        SELECT m.id, s.source_id, '', m.source_updated_at
          FROM media m
          JOIN (SELECT DISTINCT media_id, source_id FROM episode WHERE source_id IS NOT NULL) s
            ON s.media_id = m.id
          JOIN (SELECT media_id FROM episode WHERE source_id IS NOT NULL
                 GROUP BY media_id HAVING COUNT(DISTINCT source_id) > 1) mu
            ON mu.media_id = m.id
         WHERE m.vod_id IS NOT NULL AND m.vod_id <> '';
      INSERT OR IGNORE INTO media_source (media_id, source_id, vod_id, updated_at)
        SELECT DISTINCT m.id, e.source_id, '', m.source_updated_at
          FROM media m
          JOIN episode e ON e.media_id = m.id
         WHERE e.source_id IS NOT NULL
           AND (m.vod_id IS NULL OR m.vod_id = '');
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS play_source;
      DROP TABLE IF EXISTS episode;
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
      CREATE INDEX IF NOT EXISTS idx_episode_media_season_source ON episode(media_id, season_number, source_id);
      CREATE INDEX IF NOT EXISTS idx_play_source_episode_id ON play_source(episode_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_episode_media_season_ep_source
        ON episode(media_id, season_number, episode_number, source_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_play_source_episode_id_url
        ON play_source(episode_id, url);
      DROP TRIGGER IF EXISTS media_ai;
      DROP TRIGGER IF EXISTS media_ad;
      DROP TRIGGER IF EXISTS media_au;
      DROP TABLE IF EXISTS media_fts;
      DROP INDEX IF EXISTS idx_media_personal_score;
      DROP INDEX IF EXISTS idx_media_type_personal_score_visible;
      DROP INDEX IF EXISTS idx_media_personal_score_visible;
      DROP INDEX IF EXISTS idx_media_vod_id;
      CREATE TABLE media_slim (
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
      INSERT INTO media_slim (
        id, title, original_title, alias, type, year, area, genre, director, "cast",
        poster_url, status, remarks, fingerprint, current_episodes, total_episodes,
        is_short_drama, duration_check_status, episode_duration, view_count, rating,
        rating_count, rating_source, rating_updated_at, hidden, kid_safe, series_group,
        series_season, source_updated_at, created_at, updated_at
      ) SELECT
        id, title, original_title, alias, type, year, area, genre, director, "cast",
        poster_url, status, remarks, fingerprint, current_episodes, total_episodes,
        is_short_drama, duration_check_status, episode_duration, view_count, rating,
        rating_count, rating_source, rating_updated_at, hidden, kid_safe, series_group,
        series_season, source_updated_at, created_at, updated_at
      FROM media;
      DROP TABLE media;
      ALTER TABLE media_slim RENAME TO media;
      CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
        title, alias, original_title,
        content='media',
        content_rowid='rowid',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS media_ai AFTER INSERT ON media BEGIN
        INSERT INTO media_fts(rowid, title, alias, original_title)
        VALUES (new.rowid, new.title, new.alias, new.original_title);
      END;
      CREATE TRIGGER IF NOT EXISTS media_ad AFTER DELETE ON media BEGIN
        INSERT INTO media_fts(media_fts, rowid, title, alias, original_title)
        VALUES ('delete', old.rowid, old.title, old.alias, old.original_title);
      END;
      CREATE TRIGGER IF NOT EXISTS media_au AFTER UPDATE ON media WHEN
        old.title IS NOT new.title OR old.alias IS NOT new.alias OR
        old.original_title IS NOT new.original_title
      BEGIN
        INSERT INTO media_fts(media_fts, rowid, title, alias, original_title)
        VALUES ('delete', old.rowid, old.title, old.alias, old.original_title);
        INSERT INTO media_fts(rowid, title, alias, original_title)
        VALUES (new.rowid, new.title, new.alias, new.original_title);
      END;
      INSERT INTO media_fts(media_fts) VALUES('rebuild');
      PRAGMA foreign_keys = ON;
    `,
  },
  {
    version: 65,
    description: 'recreate_media_indexes_after_slim_rebuild',
    // v64 重建 media 表时旧索引随 DROP TABLE 一并消失，但迁移是逐条执行、失败不阻断，
    // 这里幂等补齐全部 media 索引（含 recommendationService 的 INDEXED BY 依赖）。
    sql: `
      CREATE INDEX IF NOT EXISTS idx_media_type ON media(type);
      CREATE INDEX IF NOT EXISTS idx_media_type_updated_at ON media(type, updated_at);
      CREATE INDEX IF NOT EXISTS idx_media_hidden ON media(hidden);
      CREATE INDEX IF NOT EXISTS idx_media_kid_safe ON media(kid_safe);
      CREATE INDEX IF NOT EXISTS idx_media_type_updated_at_visible ON media(type, updated_at)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_type_year ON media(type, year);
      CREATE INDEX IF NOT EXISTS idx_media_type_area ON media(type, area);
      CREATE INDEX IF NOT EXISTS idx_media_type_genre ON media(type, genre);
      CREATE INDEX IF NOT EXISTS idx_media_type_year_visible ON media(type, year)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_type_area_visible ON media(type, area)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_type_genre_visible ON media(type, genre)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_is_short_drama_visible ON media(type, is_short_drama)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_fingerprint ON media(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_media_updated_at_visible ON media(updated_at)
        WHERE (hidden IS NULL OR hidden = 0);
      CREATE INDEX IF NOT EXISTS idx_media_source_source_vod ON media_source(source_id, vod_id);
      CREATE INDEX IF NOT EXISTS idx_media_detail_fetched_at ON media_detail(fetched_at);
    `,
  },
  {
    version: 66,
    description: 'restore_fts_director_cast_columns',
    // v64 建 media_fts 时只索引 (title, alias, original_title)，与桌面端 S2 瘦身一致；
    // 但这会让「≥3 字演员/导演名」在 FTS 路径搜不到（MATCH 命中 0 且不回落 LIKE）。
    // 这里恢复 5 列并重建索引；新装用户 v64→v66 顺序执行，最终结构一致。
    sql: `
      DROP TRIGGER IF EXISTS media_ai;
      DROP TRIGGER IF EXISTS media_ad;
      DROP TRIGGER IF EXISTS media_au;
      DROP TABLE IF EXISTS media_fts;
      DROP TABLE IF EXISTS media_fts_data;
      DROP TABLE IF EXISTS media_fts_idx;
      DROP TABLE IF EXISTS media_fts_content;
      DROP TABLE IF EXISTS media_fts_docsize;
      DROP TABLE IF EXISTS media_fts_config;
      CREATE VIRTUAL TABLE media_fts USING fts5(
        title, alias, original_title, director, cast,
        content='media',
        content_rowid='rowid',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS media_ai AFTER INSERT ON media BEGIN
        INSERT INTO media_fts(rowid, title, alias, original_title, director, cast)
        VALUES (new.rowid, new.title, new.alias, new.original_title, new.director, new.cast);
      END;
      CREATE TRIGGER IF NOT EXISTS media_ad AFTER DELETE ON media BEGIN
        INSERT INTO media_fts(media_fts, rowid, title, alias, original_title, director, cast)
        VALUES ('delete', old.rowid, old.title, old.alias, old.original_title, old.director, old.cast);
      END;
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
      INSERT INTO media_fts(media_fts) VALUES('rebuild');
    `,
  },
  {
    // v67 云同步本地表与变更捕获触发器（P3）。
    // SQL 直接引用 core 的 SYNC_SCHEMA_SQL：与桌面端 SCHEMA_SQL 同一份定义，永不漂移。
    version: 67,
    description: 'create_cloud_sync_tables_and_triggers',
    sql: SYNC_SCHEMA_SQL,
  },
];

/**
 * DatabaseProvider 的 expo-sqlite 实现（移动端）。
 * SQL 语句与桌面端 TauriSqlProvider 完全一致，仅底层 API 不同。
 */
export class ExpoSqliteProvider implements DatabaseProvider {
  private db: SQLite.SQLiteDatabase | null = null;
  private readDb: SQLite.SQLiteDatabase | null = null;

  /** 迁移进度上报（percent 0-100，label 当前阶段文案）。 */
  private migrationProgressCb?: (p: MigrationProgress) => void;

  constructor(options?: { onMigrationProgress?: (p: MigrationProgress) => void }) {
    this.migrationProgressCb = options?.onMigrationProgress;
  }

  private reportProgress(percent: number, label: string): void {
    this.migrationProgressCb?.({ percent: Math.min(100, Math.max(0, Math.round(percent))), label });
  }

  /**
   * 取库文件真实大小（字节）。这是「占用了多少磁盘」的直接答案，不依赖 PRAGMA 能否返回结果行。
   * 顺序：表值 PRAGMA（`SELECT * FROM pragma_page_count`，iOS/Android 均可靠，桌面端同一写法）
   * → 库文件真实大小兜底。
   */
  private async getDbSizeBytes(): Promise<number> {
    try {
      const pc = await this.db!.getFirstAsync<{ page_count: number }>('SELECT * FROM pragma_page_count');
      const ps = await this.db!.getFirstAsync<{ page_size: number }>('SELECT * FROM pragma_page_size');
      const bytes = Number(pc?.page_count ?? 0) * Number(ps?.page_size ?? 0);
      if (bytes > 0) return bytes;
    } catch {
      // 落到文件大小
    }
    try {
      const f = new File(Paths.document, 'SQLite/movieapp.db');
      if (f.exists) return Number(f.size ?? 0);
    } catch {
      // 落到 0（= 无法确定）
    }
    return 0;
  }

  /**
   * 磁盘预检：可用空间 < 库大小×2 时抛 MigrationDiskError，不执行任何迁移（库不被改动）。
   *
   * 历史缺陷（曾使预检在 iOS 上彻底失效，空间不足也放行）：旧实现用 `getFirstAsync('PRAGMA page_count')`
   * 取库大小，expo-sqlite 在 iOS 上对该语句形式不返回结果行 → dbBytes=0 → 静默 return。
   * 现在库大小走表值 PRAGMA / 文件大小兜底，且「无法验证」与「空间不足」严格区分、必有日志，
   * 不再存在无声放弃校验的路径。
   */
  private async ensureDiskCapacity(): Promise<void> {
    const fmt = (n: number) => `${(n / 1073741824).toFixed(2)}GB`;

    const dbBytes = await this.getDbSizeBytes();
    if (!(dbBytes > 0)) {
      console.warn('[DB] 磁盘预检：无法确定库大小，跳过本次校验（注意：这不是「空间充足」的结论）');
      return;
    }

    let free: number;
    try {
      const v = await getFreeDiskStorageAsync();
      if (v == null) {
        console.warn('[DB] 磁盘预检：可用空间返回为空，跳过本次校验（注意：这不是「空间充足」的结论）');
        return;
      }
      free = Number(v);
    } catch (err) {
      console.warn(
        '[DB] 磁盘预检：读取可用空间失败，跳过本次校验（注意：这不是「空间充足」的结论）：',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const need = dbBytes * 2;
    if (free < need) {
      console.error(`[DB] 磁盘空间不足，无法完成数据库升级：需要约 ${fmt(need)}，当前可用 ${fmt(free)}（库 ${fmt(dbBytes)}）`);
      throw new MigrationDiskError(need, free, dbBytes);
    }
    console.warn(`[DB] 磁盘预检通过：库 ${fmt(dbBytes)}，需要 ${fmt(need)}，系统报告可用 ${fmt(free)}`);
  }

  /** 儿童模式开关缓存（启动时由 system_config 初始化，setKidModeActive 同步更新）。 */
  private kidModeActive = false;

  /**
   * TV 端首字母索引开关（仅 TV 调 enableInitialsSearch 后为 true，手机端恒 false）。
   * 打开后：upsertMedia 入队、后台批量建索引、searchMedia 对纯字母数字关键词走联合检索。
   */
  private initialsEnabled = false;
  private initialsComputer: InitialsComputer | null = null;

  /** 首字母索引异步批量队列：upsertMedia 只入队，flushInitialsQueue 定时批量写 FTS，
   *  避免每部片子在采集事务内同步 SELECT+FTS 写拖慢采集。 */
  private pendingInitialsQueue: { fingerprint: string; initials: string; updatedAt: string }[] = [];
  private initialsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly INITIALS_FLUSH_INTERVAL_MS = 2000;
  private static readonly INITIALS_BATCH_SIZE = 50;

  /** 推荐排序「候选∩筛选」视图缓存：同筛选键 120s 内复用，翻页只需对有序候选切片（毫秒级）。 */
  private recommendViewCache: { key: string; view: number[]; at: number } | null = null;

  /** 事务互斥队列：expo 单连接下多个 withTransactionAsync 交错会导致
   *  「cannot start a transaction within a transaction」；FIFO 串行保证 BEGIN/COMMIT 成对。 */
  private txQueue: Promise<void> = Promise.resolve();
  /** 当前事务嵌套深度（>0 表示事务内）：同连接上嵌套开事务会自锁，需直接放行。 */
  private txDepth = 0;

  private wrapWithRetry(db: any): any {
    const isLockError = (error: any): boolean => {
      const msg = (error?.message || String(error)).toLowerCase();
      return msg.includes('database is locked') || msg.includes('code 5') || msg.includes('busy') || msg.includes('locked');
    };

    const createRetryFn = (originalFn: any) => {
      return async (...args: any[]) => {
        let lastError: Error | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            return await originalFn.apply(db, args);
          } catch (error: any) {
            lastError = error;
            if (isLockError(error) && attempt < 4) {
              const delay = Math.min(100 * Math.pow(2, attempt), 1500);
              await new Promise(resolve => setTimeout(resolve, delay));
              continue;
            }
            throw error;
          }
        }
        throw lastError;
      };
    };

    const execAsync = createRetryFn(db.execAsync.bind(db));
    const runAsync = createRetryFn(db.runAsync.bind(db));
    const getFirstAsync = createRetryFn(db.getFirstAsync.bind(db));
    const getAllAsync = createRetryFn(db.getAllAsync.bind(db));

    return new Proxy(db, {
      get(target, prop) {
        if (prop === 'execAsync') return execAsync;
        if (prop === 'runAsync') return runAsync;
        if (prop === 'getFirstAsync') return getFirstAsync;
        if (prop === 'getAllAsync') return getAllAsync;
        return (target as any)[prop];
      },
    });
  }

  async init(): Promise<void> {
    if (this.db) return;
    const timing: Record<string, number> = {};
    let stepStart = Date.now();
    const mark = (label: string) => { timing[label] = Date.now() - stepStart; stepStart = Date.now(); };

    const rawDb = await SQLite.openDatabaseAsync('movieapp.db');
    const wrappedDb = this.wrapWithRetry(rawDb);
    this.db = wrappedDb;
    mark('open_write_db');

    // 执行 PRAGMA（PRAGMA 语句无触发器体，可简单按 ; 拆分）
    const pragmas = PRAGMA_SQL.split(';').map((s: string) => s.trim()).filter(Boolean);
    for (const stmt of pragmas) {
      await wrappedDb.execAsync(stmt);
    }
    mark('pragmas');


// 主键重建状态必须在 runMigrations() 之前采集：SCHEMA_SQL 自身即用 INTEGER 主键，
    // 之后采集会把全新安装误判为「已重建」（详见 detectPkRebuildState 注释）。
    this.pkRebuildState = await this.detectPkRebuildState();

    await this.runMigrations();
    mark('migrations');

    // 主键 INTEGER 化迁移：老库字符串主键 → 自增整数主键。置 runMigrations 之后执行，
    // 因为重建的 INSERT ... SELECT 依赖迁移 2~60 补齐的列；重建会 DROP 掉索引与 FTS，
    // 故紧随其后补跑一次 SCHEMA_SQL（见 reapplySchemaAfterRebuild）。
    const pkResult = await this.migratePkToInteger();
    mark('pk_integer');

    if (pkResult !== 'skipped') {
      await this.reapplySchemaAfterRebuild();
    }

    // 初始化儿童模式开关缓存（启动时读一次，作为查询层过滤的唯一依据）
    const kidModeRow = (await wrappedDb.getFirstAsync(
      "SELECT value FROM system_config WHERE key = 'parental.kidMode'"
    )) as { value: string } | null;
    this.kidModeActive = kidModeRow?.value === '1';
    mark('kid_mode');

    // 启动收束 WAL：仅当上次会话残留的 -wal 文件超过阈值才 TRUNCATE。
    // 小 WAL（<8MB）截断收益极小，却要在启动关键路径上做一次全量回写；阈值化后
    // 「异常退出残留几百 MB WAL」的场景仍会收束，正常启动则跳过（回写由 autocheckpoint 兜住）。
    // 位置必须在「打开读连接」之前，且此刻 UI 尚未渲染（各端 App 均以 ready 门控，init 返回前
    // 不挂任何页面）→ 写连接独占、无在飞语句，必然成功。
    // 取不到文件大小（API 异常）时按「未知」处理 → 仍执行截断（保持旧行为，不做静默降级）。
    const WAL_TRUNCATE_THRESHOLD_BYTES = 8 * 1024 * 1024;
    let walBytes = -1;
    try {
      const walFile = new File(Paths.document, 'SQLite/movieapp.db-wal');
      walBytes = walFile.exists ? Number(walFile.size ?? 0) : 0;
    } catch {
      walBytes = -1;
    }
    const tWal = Date.now();
    if (walBytes < 0 || walBytes >= WAL_TRUNCATE_THRESHOLD_BYTES) {
      try {
        await wrappedDb.execAsync('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch (err) {
        // 失败不阻断启动：仅损失本次 WAL 文件截断（回写由 autocheckpoint 兜住）
        console.error('[DB] WAL checkpoint 失败:', err);
      }
    }
    timing.wal_checkpoint = Date.now() - tWal;

    // 独立读连接：WAL 下与写连接并发，采集大量写库时 UI 查询不再排队阻塞。
    // 读连接必须在前台就绪，否则读方法拿到 null。
    this.readDb = this.wrapWithRetry(await SQLite.openDatabaseAsync('movieapp.db'));
    for (const stmt of pragmas) {
      await this.readDb!.execAsync(stmt);
    }
    mark('open_read_db');

    // 首屏必需步骤已就绪即返回；重活（索引/数据修复/WAL收束等）全部移后台执行
    timing.total_front = Date.now() - stepStart;
    void this.postInitMaintenance(timing);
  }

  private async postInitMaintenance(frontTiming: Record<string, number>): Promise<void> {
    try {
      const timing: Record<string, number> = {};
      const t0 = Date.now();

      // fixGenre 历史数据修复：一次性（done 标记）且仅在存在坏数据时才跑。
      const doneFile = new File(Paths.document, 'genre_fix.done');
      if (!doneFile.exists) {
        const tFix = Date.now();
        const needFix = await this.db!.getFirstAsync<{ id: string; genre: string }>(
          "SELECT id, genre FROM media WHERE genre IS NOT NULL AND genre LIKE '%[\"%' AND genre LIKE '%,%' LIMIT 1"
        );
        if (needFix) {
          await this.fixGenreData();
        }
        doneFile.write('1');
        timing.post_fixGenre = Date.now() - tFix;
      } else {
        timing.post_fixGenre = 0;
      }

      const tIdx = Date.now();
      await this.db!.execAsync('CREATE INDEX IF NOT EXISTS idx_episode_source_id_media_id ON episode(source_id, media_id);');
      await this.db!.execAsync('CREATE INDEX IF NOT EXISTS idx_play_source_episode_id ON play_source(episode_id);');
      // favorite 不再建普通索引 idx_favorite_media_id（v57 起改由 UNIQUE 索引 uq_favorite_media_id 承担）
      await this.db!.execAsync('CREATE INDEX IF NOT EXISTS idx_watch_history_media_id ON watch_history(media_id);');
      // 刷新查询规划统计（毫秒级）：全量采集后行分布变化大
      await this.db!.execAsync('PRAGMA optimize;').catch(() => undefined);
      timing.post_indexes = Date.now() - tIdx;

      const tSync = Date.now();
      await this.syncHiddenByGenres();
      timing.post_syncHidden = Date.now() - tSync;

      const tHttps = Date.now();
      await this.upgradeSourceUrlsToHttps();
      timing.post_upgradeHttps = Date.now() - tHttps;

      const tPrune = Date.now();
      await this.handlePruneOversizedFailedItems();
      timing.post_prune = Date.now() - tPrune;

      // 按需详情缓存 LRU：只保留最近 300 条媒体的剧集/播放地址（有播放进度的永不淘汰）
      const tDetail = Date.now();
      await this.pruneMediaDetailCache(300).catch(() => 0);
      timing.post_detail_prune = Date.now() - tDetail;

      // 升级/大采集后的空间与碎片整理：
      //  - 迁移 DROP episode/play_source 会留下大量 freelist 页（库文件不自动缩小）；
      //  - 全量采集后行在文件里散落，回表查询会变慢（实测 1770ms → VACUUM 后 47ms）。
      // 只在「有 pending 标记或 freelist 超阈值」且磁盘够用时执行；失败保留 pending 下次重试。
      const tVacuum = Date.now();
      try {
        const maintenance = new DbMaintenanceService(this, {
          freeBytes: async () => {
            try {
              const v = await getFreeDiskStorageAsync();
              return typeof v === 'number' && Number.isFinite(v) ? v : null;
            } catch {
              return null;
            }
          },
        });
        const decision = await maintenance.shouldAutoRun();
        if (decision.ok) {
          console.log(`[DB] 启动维护：${decision.reason}，执行 VACUUM…`);
          const r = await maintenance.runVacuum();
          if (r.ok) {
            console.log(
              `[DB] VACUUM 完成 ${(r.beforeBytes / 1048576).toFixed(0)}MB → ${(r.afterBytes / 1048576).toFixed(0)}MB`
            );
          } else {
            console.warn('[DB] VACUUM 失败（保留 pending 下次重试）:', r.error);
          }
        }
      } catch (e) {
        console.warn('[DB] VACUUM 跳过:', e instanceof Error ? e.message : String(e));
      }
      timing.post_vacuum = Date.now() - tVacuum;

      // WAL 收束已移至 init() 前台、open_read_db 之前执行：在后台与 UI 同连接并发时，
      // wal_checkpoint 一旦与同连接在飞语句相撞即抛 SQLITE_LOCKED（详见 init() 内注释）。
      timing.post_total = Date.now() - t0;

      const fullTiming = Object.assign({}, frontTiming, timing);
      try {
        const f = new File(Paths.document, 'init_timings.json');
        f.write(JSON.stringify(fullTiming));
      } catch (e) {
        console.error('[DB] init_timings 写入失败:', e);
      }
    } catch (err) {
      console.error('[DB] postInitMaintenance 失败:', err);
    }
  }

  private async handlePruneOversizedFailedItems(): Promise<void> {
    try {
      // 仅清理已结束状态（COMPLETED/FAILED/ABANDONED）的超大失败明细，
      // 绝不动 RUNNING/PENDING 等未完成任务（其续采依赖 currentPage/failed_items 等）。
      await this.db!.runAsync(
        "UPDATE collect_task SET failed_items = NULL WHERE status IN ('COMPLETED','FAILED','ABANDONED') AND failed_items IS NOT NULL AND length(failed_items) > 131072"
      );
    } catch (err) {
      console.error('[DB] 清理超大 failed_items 失败:', err);
    }
  }

  private async runMigrations(): Promise<void> {
    await this.db!.execAsync(`
      CREATE TABLE IF NOT EXISTS migrations (
        version INTEGER PRIMARY KEY,
        description TEXT,
        applied_at TEXT
      );
    `);

    const result = await this.db!.getFirstAsync<{ version: number }>(
      'SELECT MAX(version) as version FROM migrations'
    );
    const currentVersion = result?.version || 0;

    for (const migration of MIGRATIONS) {
      if (migration.version > currentVersion) {
        for (const stmt of splitSqlStatements(migration.sql)) {
          try {
            await this.db!.execAsync(stmt);
          } catch (e) {
            console.warn(`Migration ${migration.version} statement failed:`, stmt, e);
          }
        }
        const now = new Date().toISOString();
        await this.db!.runAsync(
          'INSERT INTO migrations (version, description, applied_at) VALUES (?, ?, ?)',
          [migration.version, migration.description, now]
        );
      }
    }
  }

  /**
   * 主键重建的逐表探针：[表名, 用于判定新旧结构的列名]。
   * 覆盖 migratePkToInteger swap 的全部 10 张表，避免只看 episode 造成的部分完成误判。
   * favorite / watch_history 的 id 本身即 TEXT（新旧一致），故探外键列 media_id。
   */
  private static readonly PK_REBUILD_PROBES: ReadonlyArray<readonly [string, string]> = [
    ['episode', 'id'],
    ['play_source', 'id'],
    ['media', 'id'],
    ['favorite', 'media_id'],
    ['impression', 'media_id'],
    ['recommend_candidates', 'media_id'],
    ['dislike', 'media_id'],
    ['media_change_log', 'media_id'],
    ['watch_history', 'media_id'],
    ['watch_line_progress', 'media_id'],
  ];

  /** init() 在 runMigrations() 之前采集的重建状态；null 表示尚未采集。 */
  private pkRebuildState: 'fresh' | 'old' | 'new' | 'mixed' | null = null;

  /**
   * 逐表判定主键重建状态：
   * - fresh  表不存在（全新安装）
   * - old    全部探针为 TEXT（老字符串主键库，需完整重建）
   * - new    全部探针为 INTEGER（重建已完成）
   * - mixed  部分 INTEGER（重建被中断，部分完成态）
   */
  private async detectPkRebuildState(): Promise<'fresh' | 'old' | 'new' | 'mixed'> {
    let probed = 0;
    let integerCount = 0;
    for (const [table, col] of ExpoSqliteProvider.PK_REBUILD_PROBES) {
      const cols =
        (await this.db!.getAllAsync<{ name: string; type: string }>(`PRAGMA table_info(${table})`)) || [];
      if (cols.length === 0) continue; // 表不存在
      const target = cols.find((c) => c.name === col);
      if (!target) continue;
      probed++;
      if (target.type.toUpperCase() === 'INTEGER') integerCount++;
    }
    if (probed === 0) return 'fresh';
    if (integerCount === 0) return 'old';
    if (integerCount === probed) return 'new';
    return 'mixed';
  }

  /** 重建收尾是否已完成（VACUUM 缩库成功并写入完成标记）。 */
  private async isPkRebuildFinalized(): Promise<boolean> {
    const row = (await this.db!.getFirstAsync(
      "SELECT value FROM system_config WHERE key = 'db.pkIntegerMigrated'"
    )) as { value: string } | null;
    return row?.value === '1';
  }

  /**
   * 重建收尾：VACUUM 归还 DROP 旧表产生的空页 + 写完成标记。
   * VACUUM 失败不阻断启动（仅损失缩库收益），此时不写标记，下次启动会重试收尾。
   */
  private async finalizePkRebuild(): Promise<void> {
    this.reportProgress(88, '正在压缩数据库体积（耗时较长，请勿关闭）');

    // 先把重建全程累积的 WAL 落盘并截断：重建 590 万行会产生 GB 级 WAL，
    // 既占磁盘又压在进程内存上（低内存设备上 VACUUM 期间易触发 bad_alloc 被系统杀死）。
    // TRUNCATE 失败不阻断，继续尝试 VACUUM。
    try {
      await this.db!.execAsync('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      console.warn('[DB] VACUUM 前 WAL checkpoint 失败（继续）:', e);
    }

    try {
      await this.db!.execAsync('VACUUM');
    } catch (e) {
      console.warn('[DB] VACUUM 失败（缩库跳过，下次启动重试）:', e);
      return;
    }
    await this.db!.runAsync(
      "INSERT OR REPLACE INTO system_config (key, value) VALUES ('db.pkIntegerMigrated', '1')"
    );
  }

  /**
   * 主键 INTEGER 化迁移（移动端）：逻辑与桌面 tauriSqlProvider.migratePkToInteger 完全一致，
   * 仅底层 API 不同（execAsync/runAsync/getAllAsync）。详见该方法的注释：
   * 触发条件、合并去重键、孤儿落 0 哨兵、FTS 先拆后建、可重入等语义全一致。
   *
   * 与桌面端的差异（有意为之）：
   * 桌面端 initSchema() 顺序为「先 PK 重建 → 后 SCHEMA_SQL」，故索引/FTS 由 SCHEMA_SQL 补回。
   * 移动端必须「先 runMigrations() → 后 PK 重建」，因为重建的 INSERT ... SELECT 使用 33 列
   * 显式列表，其中 rating / personal_score / series_group / vod_id 等列依赖迁移 2~60 的
   * ALTER TABLE ADD COLUMN 先补齐，提前重建会因缺列而整条 SELECT 失败。
   * 因此移动端改为：重建完成后由 init() 补跑一次 SCHEMA_SQL 并重建 FTS 内容（见 reapplySchemaAfterRebuild）。
   *
   * 返回值供 init() 判断是否需要补跑 SCHEMA_SQL：
   * - skipped   无需动作（全新安装，或重建与收尾均已完成）
   * - rebuilt   本次执行了完整重建
   * - finalized 重建早已完成，本次只补了收尾
   */
  private async migratePkToInteger(): Promise<'skipped' | 'rebuilt' | 'finalized'> {
    // 状态必须在 runMigrations() 之前采集：SCHEMA_SQL 自身即用 INTEGER 主键
    // （schema.ts media/episode/play_source 均为 id INTEGER PRIMARY KEY），
    // 若在 SCHEMA_SQL 之后采集，全新建库会被误判为「已重建」而白跑一次 VACUUM。
    const state = this.pkRebuildState ?? (await this.detectPkRebuildState());

    if (state === 'fresh') return 'skipped'; // 全新安装：SCHEMA_SQL 已建正确结构

    if (state === 'mixed') {
      // 重建 swap 顺序为 episode → play_source → media → favorite → …，
      // 中断只会产生「前缀已换、后缀未换」的部分完成态。此时整体重跑并不安全：
      // m_map/ep_map/ps_map 在流程开头已 DROP（重建时靠它们做 old→new 映射），
      // 已换表的外键列是新 INTEGER 值，与 m.old(TEXT) 匹配不到 → 整表数据丢失。
      // 故宁可启动失败并明示，也不静默产出半迁移库。
      const err = new Error(
        '检测到数据库处于主键迁移「部分完成」状态（重建被中断）。' +
          '为避免数据错位，已中止启动；请从升级前的备份恢复数据库后重试。'
      );
      console.error('[DB] 主键 INTEGER 迁移处于部分完成状态，中止启动：', err.message);
      throw err;
    }

    if (state === 'new') {
      // 全部表已是新结构：重建本体已完成。缺标记说明收尾（VACUUM 缩库）被中断，
      // 只补收尾，不重复重建（避免每次启动都全表重扫）。
      if (await this.isPkRebuildFinalized()) return 'skipped';
      console.warn('[DB] 主键 INTEGER 重建已完成但收尾被中断，仅补做缩库收尾…');
      await this.finalizePkRebuild();
      return 'finalized';
    }

    console.warn('[DB] 检测到旧字符串主键库，开始主键 INTEGER 迁移（590 万行级，可能耗时，允许中断重试）...');
    const exec = (sql: string) => this.db!.execAsync(sql);

    // 磁盘预检：不足则拒绝并提示，防大规模重建期间写爆
    await this.ensureDiskCapacity();
    this.reportProgress(1, '正在检查并清理上次迁移残留');

    // 可重入：清上一轮残留的临时表
    for (const t of [
      'media_pkv2', 'episode_pkv2', 'play_source_pkv2',
      'favorite_pkv2', 'impression_pkv2', 'recommend_candidates_pkv2',
      'dislike_pkv2', 'media_change_log_pkv2', 'watch_history_pkv2', 'watch_line_progress_pkv2',
      'm_map', 'ep_map', 'ps_map',
    ]) {
      await exec(`DROP TABLE IF EXISTS ${t}`);
    }
    await exec('DROP TRIGGER IF EXISTS media_ai');
    await exec('DROP TRIGGER IF EXISTS media_au');
    await exec('DROP TRIGGER IF EXISTS media_ad');
    await exec('DROP TABLE IF EXISTS media_fts');

    // 项目规则「重建表标准流程」第 1 步：关闭外键校验，此前遗漏导致迁移硬失败。
    // 1) *_pkv2 已带真实 FK 约束（episode.media_id / play_source.episode_id，对齐 SCHEMA_SQL），
    //    而旧库本就残留悬空 play_source（历史缺陷），开着 FK 时
    //    「INSERT INTO play_source_pkv2 SELECT ... FROM play_source」被约束当场拒绝：
    //    实测旧库报 FOREIGN KEY constraint failed，迁移在第 3 张表中止、App 起不来。
    // 2) 换表阶段的 DROP TABLE / RENAME 也会被 FK 误判。
    // 注意：PRAGMA foreign_keys 在事务内是 no-op；此处每条语句独立 autocommit，可生效。
    await exec('PRAGMA foreign_keys = OFF');
    // 存量孤儿不清理，迁移后 foreign_keys=ON 时任何触碰这些行的写操作都会抛错、
    // foreign_key_check 也永远不为 0，故在重建前先洗一遍。
    await this.purgeOrphanRowsBeforeRebuild();

    this.reportProgress(3, '正在重建影片数据');

    await exec(`CREATE TABLE media_pkv2 (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, original_title TEXT, alias TEXT, type TEXT NOT NULL,
      year INTEGER NOT NULL, area TEXT, genre TEXT, director TEXT, cast TEXT, description TEXT,
      poster_url TEXT, backdrop_url TEXT, status TEXT, remarks TEXT, fingerprint TEXT UNIQUE,
      current_episodes INTEGER, total_episodes INTEGER, is_short_drama INTEGER DEFAULT 0,
      duration_check_status TEXT, episode_duration INTEGER, view_count INTEGER DEFAULT 0,
      rating REAL, rating_count INTEGER, rating_source TEXT, rating_updated_at TEXT,
      hidden INTEGER DEFAULT 0, kid_safe INTEGER, personal_score INTEGER DEFAULT 0,
      series_group TEXT, series_season INTEGER, source_updated_at TEXT, vod_id TEXT, created_at TEXT, updated_at TEXT
    )`);
    await exec(`INSERT INTO media_pkv2 (
        title, original_title, alias, type, year, area, genre, director, "cast", description,
        poster_url, backdrop_url, status, remarks, fingerprint, current_episodes, total_episodes,
        is_short_drama, duration_check_status, episode_duration, view_count, rating, rating_count,
        rating_source, rating_updated_at, hidden, kid_safe, personal_score, series_group,
        series_season, source_updated_at, vod_id, created_at, updated_at
      ) SELECT
        title, original_title, alias, type, year, area, genre, director, "cast", description,
        poster_url, backdrop_url, status, remarks, fingerprint, current_episodes, total_episodes,
        is_short_drama, duration_check_status, episode_duration, view_count, rating, rating_count,
        rating_source, rating_updated_at, hidden, kid_safe, personal_score, series_group,
        series_season, source_updated_at, vod_id, created_at, updated_at
      FROM media ORDER BY rowid`);
    await exec('CREATE TABLE m_map (old TEXT PRIMARY KEY, new INTEGER)');
    // 按 rowid 排行对齐：旧 media 可能有 rowid 空洞，直接 oldm.rowid=newm.rowid 会整列
    // 错位并漏掉尾部媒体（实测桌面真实库 12,036 个媒体全丢、214,855 个映射错位）。
    // 旧行按 rowid 排行 = media_pkv2 的插入序（INSERT ORDER BY rowid，id 自增连续），排行相等即同一条。
    await exec(`INSERT INTO m_map
      SELECT oldm.id, newm.id
      FROM (SELECT id, row_number() OVER (ORDER BY rowid) AS rn FROM media) oldm
      JOIN media_pkv2 newm ON newm.id = oldm.rn`);
    this.reportProgress(12, '正在重建剧集数据（数据量较大，较耗时）');

    await exec(`CREATE TABLE episode_pkv2 (
      id INTEGER PRIMARY KEY, media_id INTEGER NOT NULL, season_number INTEGER DEFAULT 1,
      episode_number INTEGER NOT NULL, title TEXT, duration INTEGER, source_id TEXT,
      FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE
    )`);
    await exec(`INSERT INTO episode_pkv2 (media_id, season_number, episode_number, title, duration, source_id)
      SELECT m.new, e.season_number, e.episode_number, e.title, e.duration, e.source_id
      FROM episode e JOIN m_map m ON e.media_id = m.old
      GROUP BY e.media_id, e.season_number, e.episode_number, e.source_id`);
    await exec('CREATE TABLE ep_map (old TEXT PRIMARY KEY, new INTEGER)');
    await exec(`INSERT INTO ep_map
      SELECT e.id, n.id
      FROM episode e
      JOIN m_map m ON e.media_id = m.old
      JOIN episode_pkv2 n
        ON m.new = n.media_id AND e.season_number = n.season_number
       AND e.episode_number = n.episode_number AND COALESCE(e.source_id, '') = COALESCE(n.source_id, '')`);
    this.reportProgress(40, '正在重建播放源数据（数据量较大，较耗时）');

    await exec(`CREATE TABLE play_source_pkv2 (
      id INTEGER PRIMARY KEY, episode_id INTEGER NOT NULL, source_id TEXT NOT NULL, source_name TEXT,
      url TEXT NOT NULL, quality TEXT, language TEXT, is_active INTEGER DEFAULT 1,
      fail_count INTEGER DEFAULT 0, last_fail_at TEXT,
      FOREIGN KEY (episode_id) REFERENCES episode(id) ON DELETE CASCADE
    )`);
    await exec(`INSERT INTO play_source_pkv2 (episode_id, source_id, source_name, url, quality, language, is_active, fail_count, last_fail_at)
      SELECT enew, source_id, source_name, url, quality, language, is_active, fail_count, last_fail_at
      FROM (SELECT ep_map.new AS enew, ps.source_id, ps.source_name, ps.url, ps.quality,
                   ps.language, ps.is_active, ps.fail_count, ps.last_fail_at
            FROM play_source ps JOIN ep_map ON ps.episode_id = ep_map.old)
      GROUP BY enew, url`);
    await exec('CREATE TABLE ps_map (old TEXT PRIMARY KEY, new INTEGER)');
    await exec(`INSERT INTO ps_map
      SELECT ps.id, n.id
      FROM play_source ps
      JOIN ep_map e ON ps.episode_id = e.old
      JOIN play_source_pkv2 n ON ps.url = n.url AND n.episode_id = e.new`);
    this.reportProgress(66, '正在迁移收藏与推荐数据');

    await exec('CREATE TABLE favorite_pkv2 (id TEXT PRIMARY KEY, media_id INTEGER NOT NULL, created_at TEXT)');
    await exec(`INSERT INTO favorite_pkv2 (id, media_id, created_at)
      SELECT f.id, COALESCE(m.new, 0), f.created_at FROM favorite f LEFT JOIN m_map m ON f.media_id = m.old`);

    await exec('CREATE TABLE impression_pkv2 (media_id INTEGER PRIMARY KEY, shown_count INTEGER DEFAULT 1, last_shown_at TEXT)');
    await exec(`INSERT INTO impression_pkv2 (media_id, shown_count, last_shown_at)
      SELECT COALESCE(m.new, 0), SUM(i.shown_count), MAX(i.last_shown_at)
      FROM impression i LEFT JOIN m_map m ON i.media_id = m.old
      GROUP BY COALESCE(m.new, 0)`);

    await exec('CREATE TABLE recommend_candidates_pkv2 (media_id INTEGER PRIMARY KEY, position INTEGER, score INTEGER DEFAULT 0, genre_group TEXT)');
    await exec(`INSERT INTO recommend_candidates_pkv2 (media_id, position, score, genre_group)
      SELECT COALESCE(m.new, 0), MAX(c.position), MAX(c.score), MAX(c.genre_group)
      FROM recommend_candidates c LEFT JOIN m_map m ON c.media_id = m.old
      GROUP BY COALESCE(m.new, 0)`);

    // 所有重型 INSERT ... SELECT（episode/play_source 各 590 万行）已执行完，
    // 此刻把累积的 WAL 回写截断。实测重建期 WAL 峰值约 1.2GB，若不中途截断，
    // 「膨胀后的主库 + GB 级 WAL」双份占用会把低端机磁盘顶穿（SQLITE_FULL）。
    try {
      await exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      console.warn('[DB] 重建中途 WAL checkpoint 失败（继续）:', e);
    }

    await exec('CREATE TABLE dislike_pkv2 (media_id INTEGER PRIMARY KEY, created_at TEXT)');
    await exec(`INSERT INTO dislike_pkv2 (media_id, created_at)
      SELECT COALESCE(m.new, 0), MAX(d.created_at)
      FROM dislike d LEFT JOIN m_map m ON d.media_id = m.old
      GROUP BY COALESCE(m.new, 0)`);

    await exec('CREATE TABLE media_change_log_pkv2 (media_id INTEGER PRIMARY KEY, change_type TEXT NOT NULL, created_at TEXT)');
    await exec(`INSERT INTO media_change_log_pkv2 (media_id, change_type, created_at)
      SELECT COALESCE(m.new, 0), MAX(ch.change_type), MAX(ch.created_at)
      FROM media_change_log ch LEFT JOIN m_map m ON ch.media_id = m.old
      GROUP BY COALESCE(m.new, 0)`);
    this.reportProgress(73, '正在迁移观看历史与播放进度');

    await exec(`CREATE TABLE watch_history_pkv2 (
      id TEXT PRIMARY KEY, media_id INTEGER NOT NULL, episode_id INTEGER, progress INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0, source_id TEXT, play_source_id INTEGER, updated_at TEXT
    )`);
    await exec(`INSERT OR REPLACE INTO watch_history_pkv2 (id, media_id, episode_id, progress, duration, source_id, play_source_id, updated_at)
      SELECT wid, mnew, enew, progress, duration, source_id, psnew, updated_at
      FROM (
        SELECT COALESCE(m.new, 0) AS mnew, COALESCE(e.new, 0) AS enew, COALESCE(p.new, 0) AS psnew,
               w.progress, w.duration, w.source_id, w.updated_at,
               'wh_' || COALESCE(m.new, 0) || '_' || COALESCE(e.new, 0) AS wid,
               ROW_NUMBER() OVER (
                 PARTITION BY COALESCE(m.new, 0), COALESCE(e.new, 0)
                 ORDER BY w.updated_at DESC
               ) AS rn
        FROM watch_history w
        LEFT JOIN m_map m ON w.media_id = m.old
        LEFT JOIN ep_map e ON w.episode_id = e.old
        LEFT JOIN ps_map p ON w.play_source_id = p.old
      ) WHERE rn = 1`);

    await exec(`CREATE TABLE watch_line_progress_pkv2 (
      media_id INTEGER NOT NULL, episode_id INTEGER, play_source_id INTEGER, source_id TEXT,
      progress INTEGER DEFAULT 0, duration INTEGER DEFAULT 0, updated_at TEXT,
      PRIMARY KEY (media_id, episode_id, play_source_id)
    )`);
    await exec(`INSERT OR REPLACE INTO watch_line_progress_pkv2 (media_id, episode_id, play_source_id, source_id, progress, duration, updated_at)
      SELECT COALESCE(m.new, 0), COALESCE(e.new, 0), COALESCE(p.new, 0), w.source_id, w.progress, w.duration, w.updated_at
      FROM watch_line_progress w
      LEFT JOIN m_map m ON w.media_id = m.old
      LEFT JOIN ep_map e ON w.episode_id = e.old
      LEFT JOIN ps_map p ON w.play_source_id = p.old`);
    this.reportProgress(82, '正在切换新旧数据');

    await exec('DROP TABLE play_source');
    await exec('ALTER TABLE play_source_pkv2 RENAME TO play_source');
    await exec('DROP TABLE episode');
    await exec('ALTER TABLE episode_pkv2 RENAME TO episode');
    await exec('DROP TABLE media');
    await exec('ALTER TABLE media_pkv2 RENAME TO media');
    await exec('DROP TABLE favorite');
    await exec('ALTER TABLE favorite_pkv2 RENAME TO favorite');
    await exec('DROP TABLE impression');
    await exec('ALTER TABLE impression_pkv2 RENAME TO impression');
    await exec('DROP TABLE recommend_candidates');
    await exec('ALTER TABLE recommend_candidates_pkv2 RENAME TO recommend_candidates');
    await exec('DROP TABLE dislike');
    await exec('ALTER TABLE dislike_pkv2 RENAME TO dislike');
    await exec('DROP TABLE media_change_log');
    await exec('ALTER TABLE media_change_log_pkv2 RENAME TO media_change_log');
    await exec('DROP TABLE watch_history');
    await exec('ALTER TABLE watch_history_pkv2 RENAME TO watch_history');
    await exec('DROP TABLE watch_line_progress');
    await exec('ALTER TABLE watch_line_progress_pkv2 RENAME TO watch_line_progress');
    this.reportProgress(86, '正在清理迁移辅助数据');
    await exec('DROP TABLE m_map');
    await exec('DROP TABLE ep_map');
    await exec('DROP TABLE ps_map');

    // 项目规则「重建表标准流程」收尾：恢复外键校验并自查残留违规。
    // 放在 finalizePkRebuild() 之前，使 VACUUM 与后续 SCHEMA_SQL 补跑都在 FK 生效下进行。
    await exec('PRAGMA foreign_keys = ON');
    try {
      const fkState = await this.db!.getFirstAsync<{ foreign_keys: number }>('PRAGMA foreign_keys');
      const violations = await this.db!.getAllAsync<unknown>('PRAGMA foreign_key_check');
      console.warn(
        `[DB] 外键校验已恢复（foreign_keys=${fkState?.foreign_keys ?? '?'}），` +
        `foreign_key_check 剩余违规 ${violations.length} 行`
      );
    } catch (e) {
      console.warn('[DB] 外键状态自查失败:', e);
    }

    // 收尾：VACUUM 归还空页 + 写完成标记（索引/FTS 由 init() 补跑 SCHEMA_SQL 恢复）
    await this.finalizePkRebuild();
    this.reportProgress(100, '数据升级完成');

    console.warn('[DB] 主键 INTEGER 迁移完成（索引与 FTS 由 init() 补跑 SCHEMA_SQL 重建）');
    return 'rebuilt';
  }

  /**
   * 重建前清理存量孤儿数据。
   *
   * 背景：episode/play_source 的 FK 约束是本轮才补齐的，但旧库里已经存在悬空行
   * （由历史缺陷「删 episode 不级联清理 play_source」产生，此前只堵住新产生、没清存量）。
   * 悬空 play_source 在迁移期会被约束拒绝，悬空行即使侥幸搬过去，迁移后 foreign_keys=ON
   * 时任何 UPDATE 到这些行的写操作都会抛错，foreign_key_check 也永远不为 0。
   *
   * 删除顺序按子→父，避免删父表时留下新的悬空子行。
   */
  private async purgeOrphanRowsBeforeRebuild(): Promise<void> {
    const del = async (label: string, sql: string) => {
      try {
        const r = await this.db!.runAsync(sql);
        if (r.changes > 0) console.warn(`[DB] 清理孤儿数据 ${label}: ${r.changes} 行`);
        return r.changes;
      } catch (e) {
        console.warn(`[DB] 清理孤儿数据 ${label} 失败:`, e);
        return 0;
      }
    };

    // 有 FK 约束的两张表：不清理则迁移必然失败
    const ps = await del('play_source（episode 不存在）',
      'DELETE FROM play_source WHERE episode_id NOT IN (SELECT id FROM episode)');
    const ep = await del('episode（media 不存在）',
      'DELETE FROM episode WHERE media_id NOT IN (SELECT id FROM media)');

    // 以下表无 FK 约束，但 media_id 是本次 TEXT→INTEGER 重建的对象，
    // 重建 SQL 用 COALESCE(m.new, 0) 填充，「不存在的 media」会被写成 0，属同一类脏数据，一并清。
    let child = 0;
    for (const t of [
      'favorite', 'impression', 'dislike', 'media_change_log',
      'recommend_candidates', 'watch_history', 'watch_line_progress',
    ]) {
      child += await del(`${t}（media 不存在）`,
        `DELETE FROM ${t} WHERE media_id NOT IN (SELECT id FROM media)`);
    }

    if (ps + ep + child > 0) {
      console.warn(`[DB] 孤儿数据清理合计: play_source ${ps} 行、episode ${ep} 行、其他 media 子表 ${child} 行`);
    } else {
      console.warn('[DB] 孤儿数据清理: 未发现存量孤儿行');
    }
  }

  /**
   * 主键重建后补跑 SCHEMA_SQL 并重建 FTS 内容。
   *
   * 背景：migratePkToInteger 会 DROP 旧表（连带删掉表上的普通/UNIQUE 索引与同步触发器）
   * 并 DROP TABLE media_fts，而 SCHEMA_SQL 只在 runMigrations() 里执行过一次、不会重跑，
   * postInit 也只补普通索引。缺失表现为：
   * - uq_episode_media_season_ep_source / uq_play_source_episode_id_url / uq_favorite_media_id
   *   丢失 → 任何 ON CONFLICT 写入报「does not match any PRIMARY KEY or UNIQUE constraint」
   * - media_fts 及其 3 个同步触发器丢失 → searchMedia 的 MATCH 查询永远返回空
   *
   * SCHEMA_SQL 全部为 IF NOT EXISTS，重复执行幂等；此处等价于桌面端「重建在前、SCHEMA_SQL 在后」的顺序效果。
   */
  private async reapplySchemaAfterRebuild(): Promise<void> {
    console.warn('[DB] 主键重建后补跑 SCHEMA_SQL，恢复 UNIQUE 索引与 FTS…');
    for (const stmt of splitSqlStatements(SCHEMA_SQL)) {
      try {
        await this.db!.execAsync(stmt);
      } catch (e) {
        console.warn('[DB] 补跑 SCHEMA_SQL 语句失败:', stmt, e);
      }
    }

    // media_fts 已在重建开头 DROP，此处 SCHEMA_SQL 重建的是空索引，必须全量回填，
    // 否则 searchMedia 的 MATCH 查询永远返回空。
    // 注意：不能用 `SELECT count(*) FROM media_fts` 判断是否为空——外部内容表（content='media'）
    // 的 count 读的是内容表行数，只要 media 非空就恒 >0，会让回填被错误跳过。桌面端 rebuildFts5
    // 同样是无条件执行这一步。
    try {
      await this.db!.execAsync("INSERT INTO media_fts(media_fts) VALUES('rebuild')");
      console.warn('[DB] media_fts 内容已回填');
    } catch (e) {
      console.warn('[DB] media_fts 回填失败（搜索可能为空）:', e);
    }

    // 上一步建 3 个 UNIQUE 索引（episode/play_source 各 590 万行）+ 回填 FTS 会再产生 GB 级 WAL，
    // 故在此回写截断。注意：「database table is locked」的真正原因是 wal_checkpoint 与
    // **同一连接上未结束的语句**相撞抛 SQLITE_LOCKED（2026-10-14 宿主实测：同连接冲突下
    // TRUNCATE/PASSIVE/FULL 三者都立即报错；跨连接读者只会等 busy_timeout 后返回 busy 行、
    // 不抛异常），不是只读连接挡住的（旧注释为误归因）。此处能生效正是因为位于
    // open_read_db 之前且无在飞语句；init() 里的启动收束同理被移到 open_read_db 之前
    // （原先放后台长期失败），否则 WAL 永久滞留、设备磁盘占用比逻辑体积多出 1GB 以上。
    try {
      await this.db!.execAsync('PRAGMA wal_checkpoint(TRUNCATE)');
      console.warn('[DB] 索引与 FTS 补跑后的 WAL 已回写截断');
    } catch (e) {
      console.warn('[DB] 补跑后 WAL checkpoint 失败（磁盘占用偏高）:', e);
    }
  }

  private async fixGenreData(): Promise<void> {
    const rows = await this.db!.getAllAsync<{ id: string; genre: string }>(
      "SELECT id, genre FROM media WHERE genre IS NOT NULL AND genre LIKE '%[\"%' AND genre LIKE '%,%'"
    );
    let fixed = 0;
    for (const row of rows) {
      try {
        const genres = JSON.parse(row.genre);
        if (!Array.isArray(genres) || genres.length === 0) continue;
        const first = genres[0];
        if (typeof first === 'string' && first.includes(',')) {
          const split = first.split(/[,，]/).filter(Boolean);
          const newGenres = [...new Set([...split, ...genres.slice(1)])];
          await this.db!.runAsync('UPDATE media SET genre = ? WHERE id = ?', [JSON.stringify(newGenres), row.id]);
          fixed++;
        }
      } catch { /* skip invalid JSON */ }
    }
    if (fixed > 0) {
      console.log(`Fixed ${fixed} media records with comma-separated genre in first element`);
    }
  }

  /**
   * 将历史内置的 HTTP 视频源地址升级为 HTTPS。
   * 仅当 code 命中且 base_url 恰好等于旧的 http:// 值时才更新，避免误改用户自定义地址。
   * iOS 端 ATS（NSAllowsArbitraryLoads=false）会拦截明文 http 请求，导致连接检查失败。
   */
  private async upgradeSourceUrlsToHttps(): Promise<void> {
    const upgrades: Array<[string, string]> = [
      ['dianyingtiantang', 'https://caiji.dyttzyapi.com/api.php/provide/vod'],
      ['liangziziyuan', 'https://cj.lziapi.com/api.php/provide/vod'],
    ];
    for (const [code, httpsUrl] of upgrades) {
      const httpUrl = 'http://' + httpsUrl.slice('https://'.length);
      await this.db!.runAsync(
        'UPDATE video_source SET base_url = ? WHERE code = ? AND base_url = ?',
        [httpsUrl, code, httpUrl]
      );
    }
  }

  // —— Media DAO ——
  async getKidModeActive(): Promise<boolean> {
    return this.kidModeActive;
  }

  async setKidModeActive(on: boolean): Promise<void> {
    const now = new Date().toISOString();
    await this.db!.runAsync(
      `INSERT INTO system_config (key, value, value_type, created_at, updated_at)
       VALUES ('parental.kidMode', ?, 'string', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [on ? '1' : '0', now, now]
    );
    this.kidModeActive = on;
  }

  async getMediaById(id: number): Promise<Media | null> {
    // description 已移到按需详情缓存 media_detail：命中缓存时随详情一并返回，未命中为 NULL
    const row = await this.db!.getFirstAsync<any>(
      `SELECT m.*, (SELECT d.description FROM media_detail d WHERE d.media_id = m.id AND d.description IS NOT NULL LIMIT 1) AS description
         FROM media m WHERE m.id = ?`,
      [id]
    );
    if (!row) return null;
    // 儿童模式下隐藏非适龄内容，保证收藏/历史等经单条直查的入口同样生效
    if (this.kidModeActive && row.kid_safe !== 1) return null;
    return rowToMedia(row);
  }

  async getMediaByFingerprint(fingerprint: string, opts?: { withinTransaction?: boolean }): Promise<Media | null> {
    // 事务内必须走写连接（readDb 快照看不到本事务未提交的写入，如 upsertMedia 后回读 id）；
    // 事务外走独立读连接：WAL 下读已提交快照，不被其他源 commit 的独占写事务阻塞
    // （多源并行采集时 prepare 阶段读不再全局串行，这是 TV 端采集吞吐的关键）。
    const conn = opts?.withinTransaction ? this.db! : (this.readDb ?? this.db!);
    const row = await conn.getFirstAsync<any>('SELECT * FROM media WHERE fingerprint = ?', [fingerprint]);
    return row ? rowToMedia(row) : null;
  }

  async getMediaBySeriesGroup(groupKey: string): Promise<Media[]> {
    const rows = await this.db!.getAllAsync<any>('SELECT * FROM media WHERE series_group = ? ORDER BY series_season ASC', [groupKey]);
    return rows.map(rowToMedia);
  }

  async listMedia(params: ListParams = {}): Promise<PaginatedResponse<Media>> {
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    // 构建过滤条件（支持表别名前缀，推荐快照 join 场景需要）
    const buildWhere = (alias: string) => {
      const col = (name: string) => (alias ? `${alias}.${name}` : name);
      const conditions: string[] = [`(${col('hidden')} IS NULL OR ${col('hidden')} = 0)`];
      if (this.kidModeActive) {
        conditions.push(`${col('kid_safe')} = 1`);
      }
      const qp: any[] = [];
      if (params.type) {
        conditions.push(`${col('type')} = ?`);
        qp.push(params.type);
      }
      if (params.year) {
        conditions.push(`${col('year')} = ?`);
        qp.push(params.year);
      }
      if (params.area) {
        conditions.push(`${col('area')} = ?`);
        qp.push(params.area);
      }
      if (params.genre) {
        conditions.push(`${col('genre')} LIKE ?`);
        qp.push(`%${params.genre}%`);
      }
      if (params.subType) {
        conditions.push(`${col('genre')} LIKE ?`);
        qp.push(`%${params.subType}%`);
      }
      if (params.isShortDrama !== undefined) {
        conditions.push(`${col('is_short_drama')} = ?`);
        qp.push(params.isShortDrama ? 1 : 0);
      }
      return { where: ` WHERE ${conditions.join(' AND ')}`, qp, conds: conditions };
    };

// 「为你推荐」（候选召回归一）+「全量可翻」：
        // 列表 = 候选段（recommend_candidates，几千行按 position 推荐序）在前 +
        //        候选外全量段（media 中不在候选表内的行，按 updated_at DESC 兜底）在后。
        // 用「推荐排序」必须能翻出所有符合筛选条件的视频，候选表只决定头部的个性化顺序；
        // 推荐外内容以新度承接，任何页/深翻都不会漏片。
        // 实现：候选表（~3k 行）全取后分批 PK 拉全列，再由 mediaMatchesFilters 在 JS 侧等价筛选
        // 并保持 position 序（带筛选条件的 IN/JOIN 被优化器转 media 大表驱动会成 s 级慢查询）。
        if (params.sort === 'recommend') {
          const { where, qp } = buildWhere('');
          const { where: whereM, qp: qpM } = buildWhere('m');
          // 全部符合筛选条件的 media 总数（推荐/最新/其它排序一致）
          let total: number;
          if (params.knownTotal !== undefined) {
            total = params.knownTotal;
          } else {
            const countRow = await this.db!.getFirstAsync<{ count: number }>(
              `SELECT COUNT(*) as count FROM media${where}`,
              qp
            );
            total = countRow?.count || 0;
          }
          const totalPages = Math.ceil(total / pageSize);
          // 候选∩筛选：保持候选表 position 序，JS 侧等价筛选（避免优化器转大表扫描）。
          // 同筛选键 120s 内复用有序候选视图，翻页只对 view 切片，无需重复全量过滤。
          const cacheKey = `${this.kidModeActive ? 'k1' : 'k0'}|${params.type ?? ''}|${params.year ?? ''}|${params.area ?? ''}|${params.genre ?? ''}|${params.subType ?? ''}|${params.isShortDrama !== undefined ? (params.isShortDrama ? 's1' : 's0') : ''}`;
          let view = this.recommendViewCache && this.recommendViewCache.key === cacheKey && Date.now() - this.recommendViewCache.at < 120000
            ? this.recommendViewCache.view
            : null;
          if (!view) {
            const candAll = await this.db!.getAllAsync<{ media_id: number }>(
              `SELECT media_id FROM recommend_candidates ORDER BY position`
            );
            const candRows = new Map<number, any>();
            const PK_BATCH = 400;
            for (let i = 0; i < candAll.length; i += PK_BATCH) {
              const chunk = candAll.slice(i, i + PK_BATCH).map((r) => r.media_id);
              const hit = await this.db!.getAllAsync<any>(
                `SELECT id, type, year, area, genre, is_short_drama, hidden, kid_safe
                 FROM media WHERE id IN (${chunk.map(() => '?').join(',')})`,
                chunk
              );
              for (const r of hit) candRows.set(r.id, r);
            }
            view = candAll
              .map((r) => r.media_id)
              .filter((id) => {
                const row = candRows.get(id);
                return !!row && mediaMatchesFilters(row, params, this.kidModeActive);
              });
            this.recommendViewCache = { key: cacheKey, view, at: Date.now() };
          }
          const candCnt = view.length;
          const slice = view.slice(offset, offset + pageSize);
          let rows: any[] = [];
          if (slice.length > 0) {
            const hitRows = await this.db!.getAllAsync<any>(
              `SELECT * FROM media WHERE id IN (${slice.map(() => '?').join(',')})`,
              slice
            );
            const byId = new Map(hitRows.map((r) => [r.id, r]));
            rows = slice.map((id) => byId.get(id)).filter(Boolean) as any[];
          }
          // 候选段不足一页时，以候选外全量按 updated_at 兜底补齐（保证每页可翻满）
          if (rows.length < pageSize) {
            const tailRows = await this.db!.getAllAsync<any>(
              `SELECT * FROM media m${whereM} AND NOT EXISTS (SELECT 1 FROM recommend_candidates rc WHERE rc.media_id = m.id)
               ORDER BY m.updated_at DESC LIMIT ? OFFSET ?`,
              [...qpM, pageSize - rows.length, Math.max(0, offset - candCnt)]
            );
            rows = rows.concat(tailRows);
          }
          return { items: rows.map(rowToMedia), meta: { page, pageSize, total, totalPages } };
        }

    const { where, qp } = buildWhere('');
    if (params.sort === 'random') {
      const excluded = params.excludeId
        ? `${where}${where ? ' AND' : ' WHERE'} id != ?`
        : where;
      const randomQp = params.excludeId ? [...qp, params.excludeId] : qp;
      const rows = await this.db!.getAllAsync<any>(
        `SELECT * FROM media${excluded} ORDER BY RANDOM() LIMIT ? OFFSET ?`,
        [...randomQp, pageSize, offset]
      );
      return { items: rows.map(rowToMedia), meta: { page, pageSize, total: 1, totalPages: 1 } };
    }
    let orderBy: string;
    switch (params.sort) {
      case 'hot':
        orderBy = 'view_count DESC, updated_at DESC';
        break;
      case 'rating':
        orderBy = 'rating DESC, rating_count DESC, view_count DESC';
        break;
      case 'year':
        orderBy = 'year DESC, updated_at DESC';
        break;
      case 'latest':
      default:
        orderBy = 'updated_at DESC';
        break;
    }

    let total: number;
    if (params.knownTotal !== undefined) {
      total = params.knownTotal;
    } else {
      const countResult = await this.db!.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) as count FROM media${where}`,
        qp
      );
      total = countResult?.count || 0;
    }
    const totalPages = Math.ceil(total / pageSize);

    const rows = await this.db!.getAllAsync<any>(
      `SELECT * FROM media${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...qp, pageSize, offset]
    );

    return { items: rows.map(rowToMedia), meta: { page, pageSize, total, totalPages } };
  }

  async upsertMedia(media: Media): Promise<void> {
    const now = new Date().toISOString();
    await this.db!.runAsync(
      `INSERT INTO media (
        title, original_title, alias, type, year, area, genre, director, "cast",
        poster_url, status, remarks, fingerprint,
        current_episodes, total_episodes, is_short_drama, duration_check_status, episode_duration,
        view_count, rating, rating_count, rating_source, rating_updated_at,
        hidden, kid_safe, series_group, series_season,
        source_updated_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET
        title = excluded.title,
        original_title = excluded.original_title,
        alias = excluded.alias,
        area = excluded.area,
        genre = excluded.genre,
        director = excluded.director,
        cast = excluded.cast,
        poster_url = excluded.poster_url,
        status = excluded.status,
        remarks = excluded.remarks,
        current_episodes = excluded.current_episodes,
        total_episodes = excluded.total_episodes,
        is_short_drama = excluded.is_short_drama,
        duration_check_status = excluded.duration_check_status,
        episode_duration = excluded.episode_duration,
        series_group = excluded.series_group,
        series_season = excluded.series_season,
        source_updated_at = excluded.source_updated_at,
        updated_at = excluded.updated_at`,
      [
        media.title, media.originalTitle || null, media.alias || null,
        media.type, media.year, media.area || null,
        JSON.stringify(media.genres), JSON.stringify(media.directors), JSON.stringify(media.actors),
        media.posterUrl || null,
        media.status || null, media.remarks || null, media.fingerprint,
        media.currentEpisodes || null, media.totalEpisodes || null,
        media.isShortDrama ? 1 : 0, media.durationCheckStatus || null, media.episodeDuration || null,
        media.viewCount || 0,
        media.rating ?? null, media.ratingCount ?? null, media.ratingSource || null, media.ratingUpdatedAt || null,
        media.hidden ? 1 : 0,
        media.kidSafe === undefined ? null : (media.kidSafe ? 1 : 0),
        media.seriesGroup || null, media.seriesSeason ?? null,
        media.sourceUpdatedAt || null,
        media.createdAt || now, now,
      ]
    );

    // TV 端首字母索引：开关打开时仅入队，由 flushInitialsQueue 定时批量写 FTS。
    // 不在采集事务内同步 SELECT id + 写 FTS，避免每部片子多 2 次 DB 操作拖慢采集。
    // 入队失败/刷新失败均可由 backfillInitials（幂等回填）补齐，不影响主数据。
    if (this.initialsEnabled && this.initialsComputer) {
      try {
        const initials = this.initialsComputer({
          title: media.title,
          alias: media.alias,
          originalTitle: media.originalTitle,
        });
        if (initials) {
          this.pendingInitialsQueue.push({
            fingerprint: media.fingerprint,
            initials,
            updatedAt: now,
          });
          this.scheduleInitialsFlush();
        }
      } catch {
        // 忽略：入队失败不阻断采集入库，可由回填补齐
      }
    }
  }

  async updateMediaStatusAndEpisodes(
    mediaId: number,
    status: string,
    currentEpisodes: number | null,
    totalEpisodes: number | null,
    updatedAt: string
  ): Promise<void> {
    await this.db!.runAsync(
      `UPDATE media SET status = ?, current_episodes = ?, total_episodes = ?, updated_at = ? WHERE id = ?`,
      [status, currentEpisodes, totalEpisodes, updatedAt, mediaId]
    );
  }

  async updateSourceSync(mediaId: number, sourceUpdatedAt: string | null, _vodId: string | null): Promise<void> {
    // vod_id 已迁至 media_source（索引层），media 表不再保存
    await this.db!.runAsync(`UPDATE media SET source_updated_at = ? WHERE id = ?`, [sourceUpdatedAt, mediaId]);
  }

  async getMediaByVodId(sourceId: string, vodId: string): Promise<Media | null> {
    // 采集跳过判定读（事务外）：走独立读连接，不被写事务阻塞
    const rows = await (this.readDb ?? this.db!).getAllAsync<any[]>(
      `SELECT m.* FROM media m JOIN media_source ms ON ms.media_id = m.id
        WHERE ms.source_id = ? AND ms.vod_id = ? LIMIT 1`,
      [sourceId, vodId]
    );
    return rows[0] ? rowToMedia(rows[0]) : null;
  }

  async getMediaByVodIdSet(sourceId: string, vodIds: string[]): Promise<Media[]> {
    const ids = vodIds.filter((v) => v != null && v !== '');
    if (ids.length === 0) return [];
    // C2 页级批量去重读（事务外）：走独立读连接
    const rows = await (this.readDb ?? this.db!).getAllAsync<any[]>(
      `SELECT m.* FROM media m JOIN media_source ms ON ms.media_id = m.id
        WHERE ms.source_id = ? AND ms.vod_id IN (${ids.map(() => '?').join(',')})`,
      [sourceId, ...ids]
    );
    return rows.map(rowToMedia);
  }

  async getMediaSourceSyncedAtSet(sourceId: string, vodIds: string[]): Promise<Map<string, string | null>> {
    const ids = vodIds.filter((v) => v != null && v !== '');
    const map = new Map<string, string | null>();
    if (ids.length === 0) return map;
    const rows = await this.db!.getAllAsync<any>(
      `SELECT vod_id AS vodId, updated_at AS updatedAt FROM media_source
        WHERE source_id = ? AND vod_id IN (${ids.map(() => '?').join(',')})`,
      [sourceId, ...ids]
    );
    for (const r of rows) map.set(String(r.vodId), r.updatedAt ?? null);
    return map;
  }

  // —— 索引层 media_source / 按需详情缓存 media_detail ——

  async upsertMediaSource(mediaId: number, sourceId: string, vodId: string, updatedAt: string | null): Promise<void> {
    await this.db!.runAsync(
      `INSERT INTO media_source (media_id, source_id, vod_id, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(media_id, source_id) DO UPDATE SET vod_id = excluded.vod_id, updated_at = excluded.updated_at`,
      [mediaId, sourceId, vodId, updatedAt]
    );
    // 一个源的 vod_id 只应对应一条 media：历史上同剧多季被合并时，旧行会残留同源同 vod 的映射，
    // 导致按 vod 回查串行。这里在写入新归属后清掉其它 media 上的同一 (source, vod) 映射。
    await this.db!.runAsync(
      `DELETE FROM media_source WHERE source_id = ? AND vod_id = ? AND media_id <> ?`,
      [sourceId, vodId, mediaId]
    );
  }

  async getMediaSourcesByMediaId(mediaId: number): Promise<Array<{ sourceId: string; vodId: string; updatedAt: string | null }>> {
    const rows = await (this.readDb ?? this.db!).getAllAsync<{ sourceId: string; vodId: string; updatedAt: string | null }>(
      `SELECT source_id AS sourceId, vod_id AS vodId, updated_at AS updatedAt
         FROM media_source WHERE media_id = ? ORDER BY updated_at DESC`,
      [mediaId]
    );
    return rows;
  }

  async deleteMediaSource(mediaId: number, sourceId: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM media_source WHERE media_id = ? AND source_id = ?', [mediaId, sourceId]);
  }

  async upsertMediaDetail(mediaId: number, sourceId: string, fetchedAt: string, description: string | null): Promise<void> {
    await this.db!.runAsync(
      `INSERT INTO media_detail (media_id, source_id, fetched_at, description) VALUES (?, ?, ?, ?)
       ON CONFLICT(media_id, source_id) DO UPDATE SET fetched_at = excluded.fetched_at, description = excluded.description`,
      [mediaId, sourceId, fetchedAt, description]
    );
  }

  async getMediaDetailMeta(mediaId: number, sourceId: string): Promise<{ fetchedAt: string; description: string | null } | null> {
    const row = await (this.readDb ?? this.db!).getFirstAsync<any>(
      'SELECT fetched_at AS fetchedAt, description FROM media_detail WHERE media_id = ? AND source_id = ?',
      [mediaId, sourceId]
    );
    return row ? { fetchedAt: row.fetchedAt, description: row.description ?? null } : null;
  }

  /**
   * 按需详情 LRU 淘汰：只保留最近抓取的 `keepMediaCount` 条媒体详情。
   * 正在观看/有进度记录的媒体（watch_history / watch_line_progress）永不淘汰，
   * 避免剧集 id 变化导致续播位置丢失。
   */
  async pruneMediaDetailCache(keepMediaCount: number): Promise<number> {
    const keep = Math.max(1, Math.floor(keepMediaCount));
    const result = await this.db!.runAsync(
      `DELETE FROM media_detail WHERE media_id IN (
         SELECT media_id FROM media_detail
          WHERE media_id NOT IN (SELECT media_id FROM watch_history)
            AND media_id NOT IN (SELECT media_id FROM watch_line_progress)
          ORDER BY fetched_at DESC
          LIMIT -1 OFFSET ?
       )`,
      [keep]
    );
    const removed = result?.changes ?? 0;
    if (removed > 0) {
      // 清理失去详情登记的媒体的剧集/播放地址缓存（FK 级联不跨这两张缓存表）
      await this.db!.runAsync(
        `DELETE FROM play_source WHERE episode_id IN (
           SELECT id FROM episode WHERE media_id NOT IN (SELECT media_id FROM media_detail)
         )`
      );
      await this.db!.runAsync(
        `DELETE FROM episode WHERE media_id NOT IN (SELECT media_id FROM media_detail)`
      );
    }
    return removed;
  }

  async clearMediaDetailCache(): Promise<void> {
    await this.db!.runAsync('DELETE FROM play_source');
    await this.db!.runAsync('DELETE FROM episode');
    await this.db!.runAsync('DELETE FROM media_detail');
  }

  async updateMediaPoster(mediaId: number, posterUrl: string | null, updatedAt: string): Promise<void> {
    await this.db!.runAsync(
      `UPDATE media SET poster_url = ?, updated_at = ? WHERE id = ?`,
      [posterUrl, updatedAt, mediaId]
    );
  }

  async updateMediaRating(
    mediaId: number,
    data: { rating: number | null; ratingCount: number | null; source: 'DOUBAN'; updatedAt: string }
  ): Promise<void> {
    await this.db!.runAsync(
      `UPDATE media SET rating = ?, rating_count = ?, rating_source = ?, rating_updated_at = ? WHERE id = ?`,
      [data.rating, data.ratingCount, data.source, data.updatedAt, mediaId]
    );
  }

  async incrementViewCount(id: number): Promise<void> {
    await this.db!.runAsync('UPDATE media SET view_count = view_count + 1 WHERE id = ?', [id]);
  }

  // —— TV 端首字母索引（仅 TV 调用；手机端开关恒 false，行为与数据库零变化）——

  /**
   * 首字母串 → bigram token 串（FTS5 ascii tokenizer 以空白分 token）。
   * 例：'LSTY' → 'LS ST TY'；检索时同样用它对关键词生成 bigram AND 表达式。
   */
  private static initialsTokens(initials: string): string {
    const s = (initials || '').toUpperCase();
    if (s.length < 2) return s;
    const grams: string[] = [];
    for (let i = 0; i < s.length - 1; i++) grams.push(s.slice(i, i + 2));
    return grams.join(' ');
  }

  /**
   * 关键词 → FTS5 MATCH 表达式：每个 bigram 作为独立短语、空格分隔（FTS5 默认 AND）。
   * 例：'LST' → '"LS" "ST"'。关键词已限定为纯字母数字，无需再转义。
   */
  private static initialsMatchExpr(keyword: string): string {
    const s = (keyword || '').toUpperCase();
    const grams: string[] = [];
    for (let i = 0; i < s.length - 1; i++) grams.push(`"${s.slice(i, i + 2)}"`);
    return grams.join(' ');
  }

  /** 写入/更新一部影片的首字母索引行（显式 rowid = media.id，O(1) 替换）。 */
  private async writeInitialsRow(mediaId: number, initials: string, mediaUpdatedAt: string): Promise<void> {
    await this.db!.runAsync(
      `INSERT OR REPLACE INTO tv_media_initials_fts(rowid, tokens, initials, src_updated_at)
       VALUES (?, ?, ?, ?)`,
      [mediaId, ExpoSqliteProvider.initialsTokens(initials), initials.toUpperCase(), mediaUpdatedAt]
    );
  }

  /**
   * 安排首字母索引批量刷新：已有定时器在跑则不重复设，避免每次入队都重置倒计时。
   * 队列攒满 INITIALS_BATCH_SIZE 时立即触发刷新，不等定时器。
   */
  private scheduleInitialsFlush(): void {
    if (this.pendingInitialsQueue.length >= ExpoSqliteProvider.INITIALS_BATCH_SIZE) {
      if (this.initialsFlushTimer) {
        clearTimeout(this.initialsFlushTimer);
        this.initialsFlushTimer = null;
      }
      void this.flushInitialsQueue();
      return;
    }
    if (this.initialsFlushTimer) return;
    this.initialsFlushTimer = setTimeout(() => {
      this.initialsFlushTimer = null;
      void this.flushInitialsQueue();
    }, ExpoSqliteProvider.INITIALS_FLUSH_INTERVAL_MS);
  }

  /**
   * 批量刷新首字母索引队列：
   * 1. 取一批（最多 INITIALS_BATCH_SIZE 条）出队；
   * 2. 一条 IN 查询把这批 fingerprint 对应的 media.id 查回；
   * 3. 一条多值 INSERT OR REPLACE 批量写 FTS 表。
   * expo-sqlite 单连接串行执行，此处与采集写库排队不冲突；失败丢弃，靠 backfillInitials 补齐。
   */
  private async flushInitialsQueue(): Promise<void> {
    if (this.pendingInitialsQueue.length === 0 || !this.db) return;

    const batch = this.pendingInitialsQueue.splice(0, ExpoSqliteProvider.INITIALS_BATCH_SIZE);
    if (this.pendingInitialsQueue.length > 0) this.scheduleInitialsFlush();

    try {
      const placeholders = batch.map(() => '?').join(',');
      const rows = await this.db.getAllAsync<{ id: number; fingerprint: string }>(
        `SELECT id, fingerprint FROM media WHERE fingerprint IN (${placeholders})`,
        batch.map((b) => b.fingerprint)
      );
      const idByFp = new Map(rows.map((r) => [r.fingerprint, r.id]));

      const values: string[] = [];
      const params: any[] = [];
      for (const b of batch) {
        const id = idByFp.get(b.fingerprint);
        if (id == null) continue;
        values.push('(?, ?, ?, ?)');
        params.push(id, ExpoSqliteProvider.initialsTokens(b.initials), b.initials.toUpperCase(), b.updatedAt);
      }
      if (values.length === 0) return;

      await this.db.runAsync(
        `INSERT OR REPLACE INTO tv_media_initials_fts(rowid, tokens, initials, src_updated_at)
         VALUES ${values.join(',')}`,
        params
      );
    } catch (err) {
      console.warn('[DB] 首字母索引批量刷新失败（可由回填补齐）:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * 打开 TV 端首字母索引：置开关 + 建私有 FTS 表（不改共享 schema.ts，不触发三路径规则）。
   * 建表失败时静默降级为「不启用」，不影响任何原有功能。
   */
  async enableInitialsSearch(compute: InitialsComputer): Promise<void> {
    this.initialsComputer = compute;
    try {
      await this.db!.execAsync(`
        CREATE VIRTUAL TABLE IF NOT EXISTS tv_media_initials_fts USING fts5(
          tokens,
          initials UNINDEXED,
          src_updated_at UNINDEXED,
          tokenize='ascii'
        );
      `);
      this.initialsEnabled = true;
    } catch (err) {
      this.initialsEnabled = false;
      console.warn('[DB] 首字母索引建表失败，已降级为不启用:', err);
    }
  }

  /**
   * 存量回填：仅对「首字母缺失 或 src_updated_at ≠ media.updated_at」的行重算（幂等可续跑）。
   * 返回本次处理条数；返回 0 表示已无待处理行。
   */
  async backfillInitials(): Promise<number> {
    if (!this.initialsEnabled || !this.initialsComputer || !this.db) return 0;
    const rows = await this.db.getAllAsync<{
      id: number;
      title: string;
      alias: string | null;
      original_title: string | null;
      updated_at: string;
    }>(
      `SELECT m.id, m.title, m.alias, m.original_title, m.updated_at
       FROM media m
       LEFT JOIN tv_media_initials_fts f ON f.rowid = m.id
       WHERE f.rowid IS NULL OR f.src_updated_at IS NULL OR f.src_updated_at != m.updated_at`
    );
    const bfs = Date.now();
    const batchSize = 500;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      await this.withTransactionAsync(async () => {
        for (const row of batch) {
          try {
            const initials = this.initialsComputer!({
              title: row.title,
              alias: row.alias,
              originalTitle: row.original_title,
            });
            if (initials) await this.writeInitialsRow(row.id, initials, row.updated_at);
          } catch {
            // 单行失败不中断回填
          }
        }
      });
      if ((i + batchSize) % 20000 === 0 || i + batchSize >= rows.length) {
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return rows.length;
  }

  /**
   * 首字母联合检索：原匹配分支 UNION 首字母 bigram FTS（粗筛）+ initials LIKE（精筛）去假阳性。
   * 仅当开关打开且关键词为纯字母/数字（长度 ≥2）时由 searchMedia 转入。
   */
  private async searchMediaWithInitials(
    keyword: string,
    params: {
      page?: number;
      pageSize?: number;
      type?: string;
      year?: number;
      area?: string;
      genre?: string;
    } = {}
  ): Promise<PaginatedResponse<Media>> {
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;
    const trimmed = keyword.trim();
    const kwUpper = trimmed.toUpperCase();

    // 原匹配分支（与 searchMedia 完全同语义，命中 id 集）
    const useFts = trimmed.length >= 3 && !/\s/.test(trimmed);
    let innerSql: string;
    const innerParams: any[] = [];
    if (useFts) {
      const ftsQuery = `"${trimmed.replace(/"/g, '""')}"`;
      innerSql =
        'SELECT m.id FROM media_fts f JOIN media m ON m.rowid = f.rowid WHERE media_fts MATCH ? AND (m.hidden IS NULL OR m.hidden = 0)';
      innerParams.push(ftsQuery);
    } else {
      const like = `%${trimmed}%`;
      innerSql =
        'SELECT m.id FROM media m WHERE (m.hidden IS NULL OR m.hidden = 0) AND (m.title LIKE ? OR m.alias LIKE ? OR m.original_title LIKE ? OR m.director LIKE ? OR m.cast LIKE ?)';
      innerParams.push(like, like, like, like, like);
    }

    // bigram AND 粗筛（'LST' → 'LS ST'）+ initials LIKE 精筛（消除 bigram 假阳性）
    const ftsMatch = ExpoSqliteProvider.initialsMatchExpr(kwUpper);

    const baseSql = `
      WITH ids AS (
        ${innerSql}
        UNION
        SELECT rowid FROM tv_media_initials_fts
         WHERE tv_media_initials_fts MATCH ?
           AND rowid IN (SELECT rowid FROM tv_media_initials_fts WHERE initials LIKE ?)
      )
      SELECT m.* FROM ids JOIN media m ON m.id = ids.id WHERE 1=1`;
    const baseParams: any[] = [...innerParams, ftsMatch, `%${kwUpper}%`];

    let where = '';
    if (this.kidModeActive) where += ' AND m.kid_safe = 1';
    if (params.type) {
      where += ' AND m.type = ?';
      baseParams.push(params.type);
    }
    if (params.year) {
      where += ' AND m.year = ?';
      baseParams.push(params.year);
    }
    if (params.area) {
      where += ' AND m.area = ?';
      baseParams.push(params.area);
    }
    if (params.genre) {
      where += ' AND m.genre LIKE ?';
      baseParams.push(`%${params.genre}%`);
    }

    const countResult = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM (${baseSql}${where})`,
      baseParams
    );
    const total = countResult?.count || 0;
    const totalPages = Math.ceil(total / pageSize);

    const rows = await this.db!.getAllAsync<any>(
      `${baseSql}${where}
       ORDER BY m.updated_at DESC
       LIMIT ? OFFSET ?`,
      [...baseParams, pageSize, offset]
    );

    return { items: rows.map(rowToMedia), meta: { page, pageSize, total, totalPages } };
  }

  async searchMedia(
    keyword: string,
    params: {
      page?: number;
      pageSize?: number;
      type?: string;
      year?: number;
      area?: string;
      genre?: string;
    } = {}
  ): Promise<PaginatedResponse<Media>> {
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const trimmed = keyword.trim();
    // TV 端首字母检索：仅当开关打开且关键词为纯字母/数字（长度 ≥2）时走联合 id 集；
    // 否则（含中文/空格/单字符/开关关闭）完全走原逻辑，不改变手机端/桌面端行为。
    if (this.initialsEnabled && /^[A-Za-z0-9]{2,}$/.test(trimmed)) {
      return this.searchMediaWithInitials(trimmed, params);
    }
    // ≥3 字符且不含内部空格才走 trigram FTS 子串索引（JOIN 形态保证 FTS 驱动，避免本就慢的全表扫）；
    // 含空格/单双字关键词 trigram 不建索引或分词与 LIKE 不一致，退回原 LIKE 语义，结果与旧版一致。
    const useFts = trimmed.length >= 3 && !/\s/.test(trimmed);

    let whereClause: string;
    let queryParams: any[];
    if (useFts) {
      // 短语查询：命中任一索引列中出现的子串；引号内双写转义。
      const ftsQuery = `"${trimmed.replace(/"/g, '""')}"`;
      whereClause = ' WHERE media_fts MATCH ? AND (m.hidden IS NULL OR m.hidden = 0)';
      queryParams = [ftsQuery];
    } else {
      const like = `%${trimmed}%`;
      whereClause = ' WHERE (m.hidden IS NULL OR m.hidden = 0) AND (m.title LIKE ? OR m.alias LIKE ? OR m.original_title LIKE ? OR m.director LIKE ? OR m.cast LIKE ?)';
      queryParams = [like, like, like, like, like];
    }

    if (this.kidModeActive) {
      whereClause += ' AND m.kid_safe = 1';
    }

    if (params.type) {
      whereClause += ' AND m.type = ?';
      queryParams.push(params.type);
    }
    if (params.year) {
      whereClause += ' AND m.year = ?';
      queryParams.push(params.year);
    }
    if (params.area) {
      whereClause += ' AND m.area = ?';
      queryParams.push(params.area);
    }
    if (params.genre) {
      whereClause += ' AND m.genre LIKE ?';
      queryParams.push(`%${params.genre}%`);
    }


    if (useFts) {
      const countResult = await this.db!.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) as count FROM media_fts f JOIN media m ON m.rowid = f.rowid${whereClause}`,
        queryParams
      );
      let total = countResult?.count || 0;

      // 演员/导演已移出 FTS 索引（体积：69MB → 14MB/23.8 万行）：片名无命中时用 LIKE 兜底，
      // 保证「按演员名搜索」仍然可用（仅无结果时触发一次，正常搜索零额外成本）。
      if (total === 0) {
        const fbParts: string[] = ['(m.hidden IS NULL OR m.hidden = 0)', '(m.director LIKE ? OR m.cast LIKE ?)'];
        const like = `%${trimmed}%`;
        const fbParams: any[] = [like, like];
        if (this.kidModeActive) fbParts.push('m.kid_safe = 1');
        if (params.type) { fbParts.push('m.type = ?'); fbParams.push(params.type); }
        if (params.year) { fbParts.push('m.year = ?'); fbParams.push(params.year); }
        if (params.area) { fbParts.push('m.area = ?'); fbParams.push(params.area); }
        if (params.genre) { fbParts.push('m.genre LIKE ?'); fbParams.push(`%${params.genre}%`); }
        const fbWhere = ' WHERE ' + fbParts.join(' AND ');
        const fbCount = await this.db!.getFirstAsync<{ count: number }>(
          `SELECT COUNT(*) as count FROM media m${fbWhere}`,
          fbParams
        );
        const fbTotal = fbCount?.count || 0;
        if (fbTotal > 0) {
          const fbRows = await this.db!.getAllAsync<any>(
            `SELECT m.* FROM media m${fbWhere} ORDER BY m.updated_at DESC LIMIT ? OFFSET ?`,
            [...fbParams, pageSize, offset]
          );
          return {
            items: fbRows.map(rowToMedia),
            meta: { page, pageSize, total: fbTotal, totalPages: Math.ceil(fbTotal / pageSize) },
          };
        }
      }

      const totalPages = Math.ceil(total / pageSize);

      const rows = await this.db!.getAllAsync<any>(
        `SELECT m.* FROM media_fts f JOIN media m ON m.rowid = f.rowid
         ${whereClause}
         ORDER BY m.updated_at DESC
         LIMIT ? OFFSET ?`,
        [...queryParams, pageSize, offset]
      );
      return { items: rows.map(rowToMedia), meta: { page, pageSize, total, totalPages } };
    }

    const countResult = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media m${whereClause}`,
      queryParams
    );
    const total = countResult?.count || 0;
    const totalPages = Math.ceil(total / pageSize);

    const rows = await this.db!.getAllAsync<any>(
      `SELECT m.* FROM media m
       ${whereClause}
       ORDER BY updated_at DESC
       LIMIT ? OFFSET ?`,
      [...queryParams, pageSize, offset]
    );

    return { items: rows.map(rowToMedia), meta: { page, pageSize, total, totalPages } };
  }

  async getGenresByType(type?: string): Promise<string[]> {
    let whereClause = 'WHERE genre IS NOT NULL AND genre != \'[]\' AND (hidden IS NULL OR hidden = 0)';
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    const rows = await this.db!.getAllAsync<{ genre: string }>(
      `SELECT DISTINCT genre FROM media ${whereClause}`,
      params
    );
    const allGenres = new Set<string>();
    for (const row of rows) {
      try {
        const genres = JSON.parse(row.genre);
        if (Array.isArray(genres)) {
          genres.forEach(g => allGenres.add(g));
        }
      } catch {
        // ignore invalid JSON
      }
    }
    return Array.from(allGenres).sort();
  }

  async getSubTypesByType(type?: string, includeHidden?: boolean, firstOnly?: boolean): Promise<string[]> {
    let whereClause = 'WHERE genre IS NOT NULL AND genre != \'[]\'';
    if (!includeHidden) {
      whereClause += ' AND (hidden IS NULL OR hidden = 0)';
    }
    if (this.kidModeActive) {
      whereClause += ' AND kid_safe = 1';
    }
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    if (firstOnly) {
      const rows = await this.db!.getAllAsync<{ genre: string }>(
        `SELECT DISTINCT genre FROM media ${whereClause}`,
        params
      );
      return extractFirstSubtypes(rows.map(row => row.genre));
    }
    const rows = await this.db!.getAllAsync<{ genre: string }>(
      `SELECT DISTINCT genre FROM media ${whereClause}`,
      params
    );
    return expandSubTypes(rows.map(row => row.genre));
  }

  async getYearsByType(type?: string): Promise<number[]> {
    let whereClause = 'WHERE (hidden IS NULL OR hidden = 0)';
    if (this.kidModeActive) {
      whereClause += ' AND kid_safe = 1';
    }
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    const dislikedRows = await this.db!.getAllAsync<{ count: number }>(
      'SELECT COUNT(*) as count FROM dislike'
    );
    if ((dislikedRows[0]?.count || 0) > 0) {
      whereClause += ' AND id NOT IN (SELECT media_id FROM dislike)';
    }
    const rows = await this.db!.getAllAsync<{ year: number }>(
      `SELECT DISTINCT year FROM media ${whereClause} ORDER BY year DESC`,
      params
    );
    return rows.map(row => row.year);
  }

  async getAreasByType(type?: string): Promise<string[]> {
    let whereClause = 'WHERE area IS NOT NULL AND (hidden IS NULL OR hidden = 0)';
    if (this.kidModeActive) {
      whereClause += ' AND kid_safe = 1';
    }
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    const rows = await this.db!.getAllAsync<{ area: string }>(
      `SELECT area FROM media ${whereClause} GROUP BY area ORDER BY COUNT(*) DESC, area`,
      params
    );
    return rows.map(row => row.area);
  }

  async hasShortDrama(type?: string): Promise<boolean> {
    let whereClause = 'WHERE is_short_drama = 1 AND (hidden IS NULL OR hidden = 0)';
    if (this.kidModeActive) {
      whereClause += ' AND kid_safe = 1';
    }
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    const result = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media ${whereClause}`,
      params
    );
    return (result?.count || 0) > 0;
  }

  // —— Episode DAO ——
  async getEpisodesByMediaId(mediaId: number, season?: number, sourceId?: string): Promise<Episode[]> {
    let sql: string;
    const params: any[] = [mediaId];
    if (season !== undefined) {
      sql = 'SELECT * FROM episode WHERE media_id = ? AND season_number = ?';
      params.push(season);
    } else {
      sql = 'SELECT * FROM episode WHERE media_id = ?';
    }
    if (sourceId) {
      sql += ' AND source_id = ?';
      params.push(sourceId);
    }
    sql += ' ORDER BY season_number ASC, episode_number ASC';
    const rows = await this.db!.getAllAsync<any>(sql, params);
    return rows.map(rowToEpisode);
  }

  async getEpisodeSourcesByMediaId(mediaId: number, season?: number): Promise<VideoSource[]> {
    // 源列表必须反映「该片在所有源的存在性」，不能只靠已缓存剧集反推：
    // S2 之后 episode 是按需拉取的 LRU 缓存（ensureDetail 只拉一个源就返回），
    // 只用 episode JOIN 会恒剩一个源（真实库 247 个多源影片里 246 个如此）。
    // 因此取并集：已缓存剧集的源（旧语义，兼容历史库）+ media_source 全部源；
    // 已缓存剧集的源排前，保证默认选中的源首屏就有剧集。
    const params: any[] = [mediaId];
    let cachedSql = `SELECT DISTINCT vs.* FROM video_source vs
             JOIN episode e ON e.source_id = vs.id
             WHERE e.media_id = ?`;
    if (season !== undefined) {
      cachedSql += ' AND e.season_number = ?';
      params.push(season);
    }
    cachedSql += ' ORDER BY vs.name ASC';
    const cachedRows = await (this.readDb ?? this.db!).getAllAsync<any>(cachedSql, params);
    const allRows = await (this.readDb ?? this.db!).getAllAsync<any>(
      `SELECT DISTINCT vs.* FROM video_source vs
         JOIN media_source ms ON ms.source_id = vs.id
        WHERE ms.media_id = ?
        ORDER BY vs.name ASC`,
      [mediaId]
    );
    const merged: VideoSource[] = [];
    const seen = new Set<string>();
    for (const row of [...cachedRows, ...allRows]) {
      const src = rowToVideoSource(row);
      if (seen.has(src.id)) continue;
      seen.add(src.id);
      merged.push(src);
    }
    return merged;
  }

  async getEpisodeById(id: number): Promise<Episode | null> {
    const row = await this.db!.getFirstAsync<any>('SELECT * FROM episode WHERE id = ?', [id]);
    return row ? rowToEpisode(row) : null;
  }

  async upsertEpisode(episode: Episode): Promise<number> {
    await this.db!.runAsync(
      `INSERT INTO episode (media_id, season_number, episode_number, title, duration, source_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(media_id, season_number, episode_number, source_id) DO UPDATE SET
         title = excluded.title,
         duration = excluded.duration`,
      [episode.mediaId, episode.seasonNumber, episode.episodeNumber, episode.title || null, episode.duration || null, episode.sourceId || null]
    );
    const row = await this.db!.getFirstAsync<{ id: number }>(
      `SELECT id FROM episode
       WHERE media_id = ? AND season_number = ? AND episode_number = ?
         AND COALESCE(source_id, '') = COALESCE(?, '')
       LIMIT 1`,
      [episode.mediaId, episode.seasonNumber, episode.episodeNumber, episode.sourceId || null]
    );
    return row?.id ?? 0;
  }

  async upsertEpisodesBatch(episodes: Episode[]): Promise<Map<string, number>> {
    const CHUNK = 100;
    for (let i = 0; i < episodes.length; i += CHUNK) {
      const chunk = episodes.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
      const params: any[] = [];
      for (const e of chunk) {
        params.push(e.mediaId, e.seasonNumber, e.episodeNumber, e.title || null, e.duration || null, e.sourceId || null);
      }
      await this.db!.runAsync(
        `INSERT INTO episode (media_id, season_number, episode_number, title, duration, source_id)
         VALUES ${placeholders}
         ON CONFLICT(media_id, season_number, episode_number, source_id) DO UPDATE SET
           title = excluded.title,
           duration = excluded.duration`,
        params
      );
    }
    const mediaIds = Array.from(new Set(episodes.map((e) => e.mediaId)));
    const map = new Map<string, number>();
    if (mediaIds.length === 0) return map;
    const rows = await this.db!.getAllAsync<{ id: number; media_id: number; season_number: number; episode_number: number; source_id: string | null }>(
      `SELECT id, media_id, season_number, episode_number, source_id FROM episode
       WHERE media_id IN (${mediaIds.map(() => '?').join(',')})`,
      mediaIds
    );
    for (const r of rows) {
      map.set(`${r.season_number}:${r.episode_number}:${r.source_id ?? ''}`, r.id);
    }
    return map;
  }

  async updateEpisodeDuration(episodeId: number, duration: number | null): Promise<void> {
    await this.db!.runAsync('UPDATE episode SET duration = ? WHERE id = ?', [duration ?? null, episodeId]);
  }

  async deleteEpisodesNotInKeys(mediaId: number, sourceId: string, keepKeys: string[]): Promise<number> {
    const keep = new Set(keepKeys);
    const rows = await this.db!.getAllAsync<{ id: number; season_number: number; episode_number: number }>(
      'SELECT id, season_number, episode_number FROM episode WHERE media_id = ? AND source_id = ?',
      [mediaId, sourceId]
    );
    const stale = rows
      .filter((r) => !keep.has(`${r.season_number}:${r.episode_number}:${sourceId}`))
      .map((r) => r.id);
    for (let i = 0; i < stale.length; i += 100) {
      const chunk = stale.slice(i, i + 100);
      const ph = chunk.map(() => '?').join(',');
      await this.db!.runAsync(`DELETE FROM play_source WHERE episode_id IN (${ph})`, chunk);
      await this.db!.runAsync(`DELETE FROM episode WHERE id IN (${ph})`, chunk);
    }
    return stale.length;
  }

  async deletePlaySourcesNotInUrls(episodeId: number, keepUrls: string[]): Promise<number> {
    const keep = new Set(keepUrls);
    const rows = await this.db!.getAllAsync<{ id: number; url: string }>(
      'SELECT id, url FROM play_source WHERE episode_id = ?',
      [episodeId]
    );
    const stale = rows.filter((r) => !keep.has(r.url)).map((r) => r.id);
    for (let i = 0; i < stale.length; i += 100) {
      const chunk = stale.slice(i, i + 100);
      const ph = chunk.map(() => '?').join(',');
      await this.db!.runAsync(`DELETE FROM play_source WHERE id IN (${ph})`, chunk);
    }
    return stale.length;
  }

  async updateMediaCurrentEpisodes(mediaId: number, currentEpisodes: number): Promise<void> {
    await this.db!.runAsync(
      'UPDATE media SET current_episodes = ? WHERE id = ? AND (current_episodes IS NULL OR current_episodes < ?)',
      [currentEpisodes, mediaId, currentEpisodes]
    );
  }

  async deleteEpisodesByMediaIdAndSourceId(mediaId: number, sourceId: string): Promise<void> {
    // 必须先删这些剧集自己的播放源：调用方（collectorService 重采集路径）是
    // 「先删后写」，剧集删掉后 id 会被 upsertEpisodesBatch 重新分配，旧播放源若不删
    // 就指向不存在的 episode（悬空记录）。实测 20 分钟可积出 5 万余条。
    // 迁移后的库没有 play_source→episode 外键（迁移重建表时未复制 FOREIGN KEY 子句，
    // 而 SCHEMA_SQL 的 CREATE TABLE IF NOT EXISTS 无法为已存在的表补约束），
    // 不能指望 ON DELETE CASCADE 兜底，必须显式清理。
    await this.db!.runAsync(
      'DELETE FROM play_source WHERE episode_id IN (SELECT id FROM episode WHERE media_id = ? AND source_id = ?)',
      [mediaId, sourceId]
    );
    await this.db!.runAsync('DELETE FROM episode WHERE media_id = ? AND source_id = ?', [mediaId, sourceId]);
  }

  async deleteAllMedia(): Promise<void> {
    await this.db!.runAsync('DELETE FROM play_source');
    await this.db!.runAsync('DELETE FROM episode');
    await this.db!.runAsync('DELETE FROM media_source');
    // 无 media 外键、不随 DELETE FROM media 级联的表：必须显式清理，
    // 否则 media id 复用会把旧的曝光/推荐/不喜欢记录错误套到新片子上。
    await this.db!.runAsync('DELETE FROM watch_line_progress');
    await this.db!.runAsync('DELETE FROM impression');
    await this.db!.runAsync('DELETE FROM recommend_candidates');
    await this.db!.runAsync('DELETE FROM media_change_log');
    await this.db!.runAsync('DELETE FROM dislike');
    await this.db!.runAsync('DELETE FROM media');
    await this.db!.runAsync('DELETE FROM favorite');
    await this.db!.runAsync('DELETE FROM watch_history');
    if (this.initialsEnabled) {
      await this.db!.runAsync('DELETE FROM tv_media_initials_fts');
    }
  }

  async deletePlaySourcesBySourceId(sourceId: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM media_source WHERE source_id = ?', [sourceId]);
    await this.db!.runAsync('DELETE FROM play_source WHERE source_id = ?', [sourceId]);
    await this.db!.runAsync(`DELETE FROM episode WHERE NOT EXISTS (SELECT 1 FROM play_source WHERE play_source.episode_id = episode.id)`);
    await this.db!.runAsync(`DELETE FROM media WHERE NOT EXISTS (SELECT 1 FROM media_source WHERE media_source.media_id = media.id)`);
    await this.db!.runAsync(`DELETE FROM favorite WHERE NOT EXISTS (SELECT 1 FROM media WHERE media.id = favorite.media_id)`);
    await this.db!.runAsync(`DELETE FROM watch_history WHERE NOT EXISTS (SELECT 1 FROM media WHERE media.id = watch_history.media_id)`);
  }

  async getDbSizeInfo(): Promise<{ pageCount: number; pageSize: number; freelistPages: number }> {
    const pc = await this.db!.getFirstAsync<{ page_count: number }>('SELECT * FROM pragma_page_count');
    const ps = await this.db!.getFirstAsync<{ page_size: number }>('SELECT * FROM pragma_page_size');
    const fl = await this.db!.getFirstAsync<{ freelist_count: number }>('SELECT * FROM pragma_freelist_count');
    return {
      pageCount: Number(pc?.page_count ?? 0),
      pageSize: Number(ps?.page_size ?? 0),
      freelistPages: Number(fl?.freelist_count ?? 0),
    };
  }

  async runVacuum(): Promise<void> {
    await this.db!.execAsync('PRAGMA wal_checkpoint(TRUNCATE);');
    await this.db!.execAsync('VACUUM');
  }

  async getMediaCountBySourceIdMap(): Promise<Map<string, number>> {
    // 采集只写 media_source（索引层），源媒体数从这里统计；episode 已降级为按需缓存
    const rows = await this.db!.getAllAsync<{ sourceId: string; count: number }>(
      `SELECT source_id as sourceId, COUNT(DISTINCT media_id) as count
       FROM media_source
       GROUP BY source_id`
    );
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.sourceId, row.count);
    }
    return map;
  }

  async deleteMediaCompletely(mediaId: number): Promise<void> {
    await this.db!.runAsync('DELETE FROM play_source WHERE episode_id IN (SELECT id FROM episode WHERE media_id = ?)', [mediaId]);
    await this.db!.runAsync('DELETE FROM episode WHERE media_id = ?', [mediaId]);
    await this.db!.runAsync('DELETE FROM favorite WHERE media_id = ?', [mediaId]);
    await this.db!.runAsync('DELETE FROM watch_history WHERE media_id = ?', [mediaId]);
    await this.db!.runAsync('DELETE FROM media WHERE id = ?', [mediaId]);
    if (this.initialsEnabled) {
      await this.db!.runAsync('DELETE FROM tv_media_initials_fts WHERE rowid = ?', [mediaId]);
    }
  }

  async deleteMediaWithoutPlaySource(): Promise<number> {
    const beforeRows = await this.db!.getAllAsync<{ count: number }>('SELECT COUNT(*) as count FROM media');
    const beforeCount = beforeRows[0]?.count || 0;

    const mediaWithoutPlaySource = await this.db!.getAllAsync<{ id: string }>(
      // 索引优先：判据从「没有播放地址」改为「没有 media_source（连按需拉取都做不到）」，
      // 否则全库都会被当成无播源清空
      `SELECT m.id FROM media m
       WHERE NOT EXISTS (
         SELECT 1 FROM media_source ms WHERE ms.media_id = m.id
       )`
    );
    
    const countToDelete = mediaWithoutPlaySource.length;
    
    if (countToDelete === 0) {
      return 0;
    }

    const batchSize = 100;
    for (let i = 0; i < mediaWithoutPlaySource.length; i += batchSize) {
      const batch = mediaWithoutPlaySource.slice(i, i + batchSize);
      const ids = batch.map(m => m.id);
      
      await this.db!.runAsync('BEGIN TRANSACTION');
      try {
        await this.db!.runAsync(
          `DELETE FROM media WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids
        );
        await this.db!.runAsync('COMMIT');
      } catch (error) {
        await this.db!.runAsync('ROLLBACK');
        throw error;
      }
    }

    await this.db!.runAsync('BEGIN TRANSACTION');
    try {
      await this.db!.runAsync('DELETE FROM favorite WHERE NOT EXISTS (SELECT 1 FROM media WHERE media.id = favorite.media_id)');
      await this.db!.runAsync('DELETE FROM watch_history WHERE NOT EXISTS (SELECT 1 FROM media WHERE media.id = watch_history.media_id)');
      await this.db!.runAsync('COMMIT');
    } catch (error) {
      await this.db!.runAsync('ROLLBACK');
      throw error;
    }

    const afterRows = await this.db!.getAllAsync<{ count: number }>('SELECT COUNT(*) as count FROM media');
    const afterCount = afterRows[0]?.count || 0;

    return beforeCount - afterCount;
  }

  async deleteNonMediaPlaySources(): Promise<number> {
    const extConditions = MEDIA_FILE_EXTENSIONS.map(ext => `url NOT LIKE '%.${ext}%'`).join(' AND ');
    const beforeRows = await this.db!.getAllAsync<{ count: number }>('SELECT COUNT(*) as count FROM play_source');
    const beforeCount = beforeRows[0]?.count || 0;
    if (beforeCount === 0) return 0;

    await this.db!.runAsync(`DELETE FROM play_source WHERE ${extConditions}`);

    await this.db!.runAsync(`DELETE FROM episode WHERE NOT EXISTS (SELECT 1 FROM play_source WHERE play_source.episode_id = episode.id)`);

    const deletedMedia = await this.deleteMediaWithoutPlaySource();
    if (deletedMedia > 0) {
      console.log(`[deleteNonMediaPlaySources] 顺带删除了 ${deletedMedia} 个无播放源的媒体`);
    }

    const afterRows = await this.db!.getAllAsync<{ count: number }>('SELECT COUNT(*) as count FROM play_source');
    const afterCount = afterRows[0]?.count || 0;
    return beforeCount - afterCount;
  }

  async hideMediaByGenres(genres: string[]): Promise<{ hidden: number }> {
    if (genres.length === 0) return { hidden: 0 };
    // 隐藏改变可见集，推荐视图缓存（120s，key 不含 hidden）必须立即失效
    this.recommendViewCache = null;
    const isUncategorized = (g: string) => g === UNCATEGORIZED_GENRE;
    const normalGenres = genres.filter(g => !isUncategorized(g));
    let conditions: string[] = [];
    const params: any[] = [];
    if (normalGenres.length > 0) {
      conditions.push(...normalGenres.map(() => 'genre LIKE ?'));
      params.push(...normalGenres.map(g => `%${g}%`));
    }
    if (genres.some(isUncategorized)) {
      conditions.push("(genre IS NULL OR genre = '' OR genre = '[]' OR json_extract(genre, '$[0]') IS NULL OR json_extract(genre, '$[0]') = '')");
    }
    await this.db!.runAsync(
      `UPDATE media SET hidden = 1 WHERE ${conditions.join(' OR ')}`,
      params
    );
    const now = new Date().toISOString();
    for (const genre of genres) {
      await this.db!.runAsync(
        'INSERT OR IGNORE INTO hidden_genre (sub_type, created_at) VALUES (?, ?)',
        [genre, now]
      );
    }
    const result = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media WHERE hidden = 1 AND (${conditions.join(' OR ')})`,
      params
    );
    return { hidden: result?.count || 0 };
  }

  async unhideMediaByGenres(genres: string[]): Promise<{ unhidden: number }> {
    if (genres.length === 0) return { unhidden: 0 };
    // 取消隐藏改变可见集，推荐视图缓存（120s，key 不含 hidden）必须立即失效
    this.recommendViewCache = null;
    const isUncategorized = (g: string) => g === UNCATEGORIZED_GENRE;
    const normalGenres = genres.filter(g => !isUncategorized(g));
    let conditions: string[] = [];
    const params: any[] = [];
    if (normalGenres.length > 0) {
      conditions.push(...normalGenres.map(() => 'genre LIKE ?'));
      params.push(...normalGenres.map(g => `%${g}%`));
    }
    if (genres.some(isUncategorized)) {
      conditions.push("(genre IS NULL OR genre = '' OR genre = '[]' OR json_extract(genre, '$[0]') IS NULL OR json_extract(genre, '$[0]') = '')");
    }
    await this.db!.runAsync(
      `UPDATE media SET hidden = 0 WHERE ${conditions.join(' OR ')}`,
      params
    );
    for (const genre of genres) {
      await this.db!.runAsync('DELETE FROM hidden_genre WHERE sub_type = ?', [genre]);
    }
    const result = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media WHERE hidden = 0 AND (${conditions.join(' OR ')})`,
      params
    );
    return { unhidden: result?.count || 0 };
  }

  async unhideMediaByIds(ids: number[]): Promise<{ unhidden: number }> {
    const validIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (validIds.length === 0) return { unhidden: 0 };
    // 取消隐藏改变可见集，推荐视图缓存必须立即失效
    this.recommendViewCache = null;

    const now = new Date().toISOString();
    let unhidden = 0;
    // 分片：避开 SQLite 变量数量上限（预览条数通常很小，仅作兜底）
    const CHUNK = 500;
    for (let i = 0; i < validIds.length; i += CHUNK) {
      const chunk = validIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      // 先登记豁免再取消隐藏：避免「已可见但未免疫」的中间态被同步逻辑重新隐藏
      await this.db!.runAsync(
        `INSERT OR IGNORE INTO media_hidden_exempt (media_id, created_at) SELECT id, ? FROM media WHERE id IN (${placeholders})`,
        [now, ...chunk]
      );
      await this.db!.runAsync(
        `UPDATE media SET hidden = 0 WHERE id IN (${placeholders})`,
        chunk
      );
      const result = await this.db!.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) as count FROM media WHERE hidden = 0 AND id IN (${placeholders})`,
        chunk
      );
      unhidden += result?.count || 0;
    }
    return { unhidden };
  }

  async getHiddenGenres(): Promise<string[]> {
    // 采集 prepare 每条新片都会读（事务外）：走独立读连接，不被写事务阻塞
    const rows = await (this.readDb ?? this.db!).getAllAsync<{ sub_type: string }>(
      'SELECT sub_type FROM hidden_genre ORDER BY sub_type'
    );
    return rows.map(row => row.sub_type);
  }

  async getHiddenMediaCount(): Promise<number> {
    const result = await this.db!.getFirstAsync<{ count: number }>(
      'SELECT COUNT(*) as count FROM media WHERE hidden = 1'
    );
    return result?.count || 0;
  }

  async syncHiddenByGenres(): Promise<number> {
    // 指纹跳过：hidden_genre 未变化则无需重扫 media（避免每次启动全表扫）
    const genreRows = await this.db!.getAllAsync<{ sub_type: string }>(
      'SELECT sub_type FROM hidden_genre ORDER BY sub_type'
    );
    const fingerprint = JSON.stringify(genreRows.map((r) => r.sub_type));
    const cfgRows = await this.db!.getAllAsync<{ value: string }>(
      "SELECT value FROM system_config WHERE key = 'db.hiddenGenreFingerprint'"
    );
    const existingFp = cfgRows.length > 0 ? cfgRows[0].value : null;
    if (existingFp !== null && existingFp === fingerprint) return 0;

    const uncategorizedCondition =
      "(genre IS NULL OR genre = '' OR genre = '[]' OR json_extract(genre, '$[0]') IS NULL OR json_extract(genre, '$[0]') = '')";
    const whereClause =
      `(hidden IS NULL OR hidden = 0) AND NOT EXISTS (SELECT 1 FROM media_hidden_exempt e WHERE e.media_id = media.id) AND (` +
      `EXISTS (SELECT 1 FROM hidden_genre hg WHERE hg.sub_type != ? AND media.genre LIKE '%' || hg.sub_type || '%')` +
      ` OR (EXISTS (SELECT 1 FROM hidden_genre WHERE sub_type = ?) AND ${uncategorizedCondition})` +
      `)`;
    const params = [UNCATEGORIZED_GENRE, UNCATEGORIZED_GENRE];
    const result = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media WHERE ${whereClause}`,
      params
    );
    const matched = result?.count || 0;
    if (matched > 0) {
      await this.db!.runAsync(
        `UPDATE media SET hidden = 1 WHERE ${whereClause}`,
        params
      );
    }
    const now = new Date().toISOString();
    await this.db!.runAsync(
      "INSERT INTO system_config (key, value, value_type, created_at, updated_at) VALUES ('db.hiddenGenreFingerprint', ?, 'string', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      [fingerprint, now, now]
    );
    return matched;
  }

  async getUncategorizedCount(type?: string, includeHidden?: boolean): Promise<number> {
    let whereClause = " WHERE (genre IS NULL OR genre = '' OR genre = '[]' OR json_extract(genre, '$[0]') IS NULL OR json_extract(genre, '$[0]') = '')";
    if (!includeHidden) {
      whereClause += ' AND (hidden IS NULL OR hidden = 0)';
    }
    const params: any[] = [];
    if (type) {
      whereClause += ' AND type = ?';
      params.push(type);
    }
    const result = await this.db!.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM media${whereClause}`,
      params
    );
    return result?.count || 0;
  }

  async getSeasonsByMediaId(mediaId: number): Promise<number[]> {
    const rows = await this.db!.getAllAsync<{ season_number: number }>(
      'SELECT DISTINCT season_number FROM episode WHERE media_id = ? ORDER BY season_number ASC',
      [mediaId]
    );
    return rows.map(row => row.season_number);
  }

  // —— PlaySource DAO ——
  async getPlaySourcesByEpisodeId(episodeId: number): Promise<PlaySource[]> {
    const rows = await this.db!.getAllAsync<any>('SELECT * FROM play_source WHERE episode_id = ?', [episodeId]);
    return rows.map(rowToPlaySource);
  }

  async hasVersionEpisodes(mediaId: number, sourceId: string): Promise<boolean> {
    const rows = await this.readDb!.getAllAsync<{ r: number }>(
      `SELECT EXISTS(
         SELECT 1 FROM play_source ps
         JOIN episode e ON e.id = ps.episode_id
         WHERE e.media_id = ? AND e.source_id = ?
           AND ps.language IS NOT NULL AND ps.language <> ''
       ) AS r`,
      [mediaId, sourceId]
    );
    return (rows[0]?.r ?? 0) === 1;
  }

  async getPlaySourceUrlsByMediaAndSource(mediaId: number, sourceId: string): Promise<string[]> {
    const rows = await this.readDb!.getAllAsync<{ url: string }>(
      `SELECT ps.url FROM play_source ps
       JOIN episode e ON e.id = ps.episode_id
       WHERE e.media_id = ? AND e.source_id = ?`,
      [mediaId, sourceId]
    );
    return rows.map((r) => r.url);
  }

  async getPlaySourceLanguagesByMedia(mediaId: number): Promise<{ language: string; episodeId: number; sourceId: string }[]> {
    const rows = await this.readDb!.getAllAsync<{ language: string; episode_id: number; source_id: string }>(
      `SELECT DISTINCT ps.language, e.id AS episode_id, e.source_id
       FROM play_source ps
       JOIN episode e ON e.id = ps.episode_id
       WHERE e.media_id = ? AND ps.language IS NOT NULL AND ps.language <> ''`,
      [mediaId]
    );
    return rows.map((r) => ({ language: r.language, episodeId: r.episode_id, sourceId: r.source_id }));
  }

  async upsertPlaySource(playSource: PlaySource): Promise<void> {
    await this.db!.runAsync(
      `INSERT INTO play_source (episode_id, source_id, source_name, url, quality, language, is_active, fail_count, last_fail_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(episode_id, url) DO UPDATE SET
         quality = excluded.quality,
         language = excluded.language`,
      [
        playSource.episodeId, playSource.sourceId, playSource.sourceName || null,
        playSource.url, playSource.quality || null, playSource.language || null, 1, 0, null,
      ]
    );
  }

  async upsertPlaySourcesBatch(playSources: PlaySource[]): Promise<void> {
    const CHUNK = 100;
    for (let i = 0; i < playSources.length; i += CHUNK) {
      const chunk = playSources.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: any[] = [];
      for (const p of chunk) {
        params.push(p.episodeId, p.sourceId, p.sourceName || null, p.url, p.quality || null, p.language || null, 1, 0, null);
      }
      await this.db!.runAsync(
        `INSERT INTO play_source (episode_id, source_id, source_name, url, quality, language, is_active, fail_count, last_fail_at)
         VALUES ${placeholders}
         ON CONFLICT(episode_id, url) DO UPDATE SET
           quality = excluded.quality,
           language = excluded.language`,
        params
      );
    }
  }

  // —— VideoSource DAO ——
  async getAllVideoSources(): Promise<VideoSource[]> {
    const rows = await this.readDb!.getAllAsync<any>('SELECT * FROM video_source ORDER BY id ASC');
    return rows.map(rowToVideoSource);
  }

  async getEnabledVideoSources(): Promise<VideoSource[]> {
    const rows = await this.readDb!.getAllAsync<any>('SELECT * FROM video_source WHERE is_enabled = 1 ORDER BY id ASC');
    return rows.map(rowToVideoSource);
  }

  async getVideoSourceById(id: string): Promise<VideoSource | null> {
    const row = await this.readDb!.getFirstAsync<any>('SELECT * FROM video_source WHERE id = ?', [id]);
    return row ? rowToVideoSource(row) : null;
  }

  async getVideoSourceByCode(code: string): Promise<VideoSource | null> {
    const row = await this.readDb!.getFirstAsync<any>('SELECT * FROM video_source WHERE code = ?', [code]);
    return row ? rowToVideoSource(row) : null;
  }

  async upsertVideoSource(source: VideoSource): Promise<void> {
    await this.db!.runAsync(
      `INSERT INTO video_source (id, code, name, base_url, type, is_enabled, health_status, last_check_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         name = excluded.name,
         base_url = excluded.base_url,
         type = excluded.type,
         is_enabled = excluded.is_enabled,
         health_status = excluded.health_status,
         last_check_at = excluded.last_check_at`,
      [source.id, source.code, source.name, source.baseUrl, source.type, source.isEnabled ? 1 : 0, source.healthStatus || null, source.lastCheckAt || null]
    );
  }

  async deleteVideoSource(id: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM video_source WHERE id = ?', [id]);
  }

  async setVideoSourceEnabled(id: string, enabled: boolean): Promise<void> {
    await this.db!.runAsync('UPDATE video_source SET is_enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  }

  async updateSourceHealth(id: string, data: {
    healthStatus: string;
    lastCheckAt?: string;
    lastSuccessAt?: string;
    failCount?: number;
    avgResponseTime?: number;
  }): Promise<void> {
    const now = new Date().toISOString();
    const updates: string[] = [];
    const params: any[] = [];
    
    updates.push('health_status = ?');
    params.push(data.healthStatus);
    
    updates.push('last_check_at = ?');
    params.push(data.lastCheckAt || now);
    
    if (data.lastSuccessAt) {
      updates.push('last_success_at = ?');
      params.push(data.lastSuccessAt);
    }
    
    if (data.failCount !== undefined) {
      updates.push('fail_count = ?');
      params.push(data.failCount);
    }
    
    if (data.avgResponseTime !== undefined) {
      updates.push('avg_response_time = ?');
      params.push(data.avgResponseTime);
    }
    
    params.push(id);
    
    await this.db!.runAsync(`UPDATE video_source SET ${updates.join(', ')} WHERE id = ?`, params);
  }

  async updateSourceLastCollectedAt(id: string, time: string): Promise<void> {
    await this.db!.runAsync('UPDATE video_source SET last_collected_at = ? WHERE id = ?', [time, id]);
  }

  async updateSourceLastIncrementalCollectedAt(id: string, time: string): Promise<void> {
    await this.db!.runAsync('UPDATE video_source SET last_incremental_collected_at = ? WHERE id = ?', [time, id]);
  }

  async incrementSourceRequestCount(id: string): Promise<void> {
    await this.db!.runAsync('UPDATE video_source SET total_requests = total_requests + 1 WHERE id = ?', [id]);
  }

  async incrementSourceFailCount(id: string): Promise<void> {
    await this.db!.runAsync('UPDATE video_source SET fail_count = fail_count + 1 WHERE id = ?', [id]);
  }

  // —— Favorite DAO ——
  async getAllFavorites(): Promise<Favorite[]> {
    const rows = await this.db!.getAllAsync<any>('SELECT * FROM favorite ORDER BY created_at DESC');
    return rows.map(rowToFavorite);
  }

  async isFavorite(mediaId: number): Promise<boolean> {
    const row = await this.db!.getFirstAsync<{ count: number }>('SELECT COUNT(*) as count FROM favorite WHERE media_id = ?', [mediaId]);
    return (row?.count || 0) > 0;
  }

  async addFavorite(mediaId: number): Promise<void> {
    const now = new Date().toISOString();
    const id = `fav_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    // INSERT OR IGNORE + uq_favorite_media_id UNIQUE 索引兜底：同一 media 重复收藏静默忽略
    await this.db!.runAsync('INSERT OR IGNORE INTO favorite (id, media_id, created_at) VALUES (?, ?, ?)', [id, mediaId, now]);
  }

  async removeFavorite(mediaId: number): Promise<void> {
    await this.db!.runAsync('DELETE FROM favorite WHERE media_id = ?', [mediaId]);
  }

  async toggleFavorite(mediaId: number): Promise<boolean> {
    const isFav = await this.isFavorite(mediaId);
    if (isFav) {
      await this.removeFavorite(mediaId);
      return false;
    } else {
      await this.addFavorite(mediaId);
      return true;
    }
  }

  // —— WatchHistory DAO ——
  async getAllWatchHistory(page: number = 1, pageSize: number = 20): Promise<WatchHistory[]> {
    const offset = (page - 1) * pageSize;
    const rows = await this.db!.getAllAsync<any>(
      'SELECT * FROM watch_history ORDER BY updated_at DESC LIMIT ? OFFSET ?',
      [pageSize, offset]
    );
    return rows.map(rowToWatchHistory);
  }

  async getWatchHistoryCount(): Promise<number> {
    const row = await this.db!.getFirstAsync<{ c: number }>(
      'SELECT COUNT(DISTINCT media_id) AS c FROM watch_history'
    );
    return Number(row?.c ?? 0);
  }

  async getWatchHistoryByEpisodeId(mediaId: number, episodeId: number): Promise<WatchHistory | null> {
    const row = await this.db!.getFirstAsync<any>(
      'SELECT * FROM watch_history WHERE media_id = ? AND episode_id = ? ORDER BY updated_at DESC LIMIT 1',
      [mediaId, episodeId]
    );
    return row ? rowToWatchHistory(row) : null;
  }

  async getAllWatchHistoryByMediaId(mediaId: number): Promise<WatchHistory[]> {
    const rows = await this.db!.getAllAsync<any>(
      'SELECT * FROM watch_history WHERE media_id = ? ORDER BY updated_at DESC',
      [mediaId]
    );
    return rows.map(rowToWatchHistory);
  }

  async upsertWatchHistory(
    mediaId: number,
    episodeId: number | null,
    progress: number,
    duration: number,
    sourceId?: string | null,
    playSourceId?: number | null,
  ): Promise<void> {
    const now = new Date().toISOString();
    const id = `wh_${mediaId}_${episodeId ?? 0}`;
    await this.db!.runAsync(
      `INSERT INTO watch_history (id, media_id, episode_id, progress, duration, source_id, play_source_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         progress = excluded.progress,
         duration = excluded.duration,
         source_id = excluded.source_id,
         play_source_id = excluded.play_source_id,
         updated_at = excluded.updated_at`,
      [id, mediaId, episodeId ?? 0, progress, duration, sourceId ?? null, playSourceId ?? null, now]
    );
  }

  async clearWatchHistory(): Promise<void> {
    await this.db!.runAsync('DELETE FROM watch_history');
    await this.db!.runAsync('DELETE FROM watch_line_progress');
  }

  async deleteWatchHistory(mediaId: number): Promise<void> {
    await this.db!.runAsync('DELETE FROM watch_history WHERE media_id = ?', [mediaId]);
    await this.db!.runAsync('DELETE FROM watch_line_progress WHERE media_id = ?', [mediaId]);
  }

  // —— WatchLineProgress DAO ——
  async getWatchLineProgressByPlaySource(mediaId: number, episodeId: number, playSourceId: number): Promise<WatchHistory | null> {
    const row = await this.db!.getFirstAsync<any>(
      'SELECT * FROM watch_line_progress WHERE media_id = ? AND episode_id = ? AND play_source_id = ? LIMIT 1',
      [mediaId, episodeId, playSourceId]
    );
    return row ? rowToWatchHistory(row) : null;
  }

  async upsertWatchLineProgress(
    mediaId: number,
    episodeId: number,
    playSourceId: number,
    progress: number,
    duration: number,
    sourceId?: string | null,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db!.runAsync(
      `INSERT INTO watch_line_progress (media_id, episode_id, play_source_id, source_id, progress, duration, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(media_id, episode_id, play_source_id) DO UPDATE SET
         source_id = excluded.source_id,
         progress = excluded.progress,
         duration = excluded.duration,
         updated_at = excluded.updated_at`,
      [mediaId, episodeId, playSourceId, sourceId ?? null, progress, duration, now]
    );
  }

  // —— SearchHistory DAO ——
  async addSearchHistory(keyword: string): Promise<void> {
    const now = new Date().toISOString();
    // 原子 UPSERT：v62 迁移后 keyword 有 UNIQUE 约束（老库已重建清洗），
    // ON CONFLICT(keyword) 保证并发/重复调用不产生多条同关键词记录（曾有「两个李乃文」）。
    await this.db!.runAsync(
      `INSERT INTO search_history (id, keyword, count, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(keyword) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
      [`sh_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`, keyword, now]
    );
  }

  async getSearchHistory(limit: number = 10): Promise<{ keyword: string; count: number }[]> {
    const rows = await this.db!.getAllAsync<{ keyword: string; count: number }>(
      'SELECT keyword, count FROM search_history ORDER BY updated_at DESC LIMIT ?',
      [limit]
    );
    return rows;
  }

  async getHotSearches(limit: number = 10): Promise<{ keyword: string; count: number }[]> {
    const rows = await this.db!.getAllAsync<{ keyword: string; count: number }>(
      'SELECT keyword, count FROM search_history ORDER BY count DESC LIMIT ?',
      [limit]
    );
    return rows;
  }

  async clearSearchHistory(): Promise<void> {
    await this.db!.runAsync('DELETE FROM search_history');
  }

  async deleteSearchHistory(keyword: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM search_history WHERE keyword = ?', [keyword]);
  }

  async recordImpressions(items: { mediaId: number; shownAt: string }[]): Promise<number[]> {
    if (items.length === 0) return [];
    const placeholders = items.map(() => '(?, ?, ?)').join(', ');
    const params: any[] = [];
    for (const item of items) {
      params.push(item.mediaId, item.shownAt, item.shownAt);
    }
    await this.db!.runAsync(
      `INSERT INTO impression (media_id, shown_count, last_shown_at)
       VALUES ${placeholders}
       ON CONFLICT(media_id) DO UPDATE SET
         shown_count = impression.shown_count + 1,
         last_shown_at = excluded.last_shown_at`,
      params
    );
    const ids = items.map((i) => i.mediaId);
    const rows = await this.db!.getAllAsync<{ media_id: number }>(
      `SELECT media_id FROM impression WHERE shown_count IN (3, 6) AND media_id IN (${ids.map(() => '?').join(', ')})`,
      ids
    );
    return rows.map((r) => r.media_id);
  }

  async replaceUserInterestTags(rows: {
    tag: string;
    tagType: 'genre' | 'director' | 'actor' | 'keyword';
    strength: number;
    sampleCount: number;
    updatedAt: string;
  }[]): Promise<void> {
    await this.db!.runAsync('DELETE FROM user_interest_tag');
    const batchSize = 100;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const placeholders = batch.map(() => '(?, ?, ?, ?, ?)').join(', ');
      const params: any[] = [];
      for (const r of batch) {
        params.push(r.tag, r.tagType, r.strength, r.sampleCount, r.updatedAt);
      }
      await this.db!.runAsync(
        `INSERT INTO user_interest_tag (tag, tag_type, strength, sample_count, updated_at) VALUES ${placeholders}`,
        params
      );
    }
  }

  async replaceRecommendationCandidates(rows: {
    mediaId: number;
    position: number;
    score: number;
    genreGroup: string;
  }[]): Promise<void> {
    await this.db!.runAsync('DELETE FROM recommend_candidates');
    const batchSize = 300;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const placeholders = batch.map(() => '(?, ?, ?, ?)').join(', ');
      const params: any[] = [];
      for (const r of batch) {
        params.push(r.mediaId, r.position, r.score, r.genreGroup);
      }
      await this.db!.runAsync(
        `INSERT INTO recommend_candidates (media_id, position, score, genre_group) VALUES ${placeholders}`,
        params
      );
    }
  }

  async resetRecommendationData(): Promise<void> {
    await this.db!.runAsync('DELETE FROM impression');
    await this.db!.runAsync('DELETE FROM user_interest_tag');
    await this.db!.runAsync('DELETE FROM recommend_candidates');
  }

  async getDislikedMediaDetail(): Promise<{ mediaId: number; title: string; createdAt: string }[]> {
    const rows = await this.db!.getAllAsync<{ media_id: number; title: string; created_at: string }>(
      `SELECT d.media_id, COALESCE(m.title, '') AS title, COALESCE(d.created_at, '') AS created_at
       FROM dislike d LEFT JOIN media m ON m.id = d.media_id
       ORDER BY d.created_at DESC`
    );
    return rows.map((r) => ({ mediaId: r.media_id, title: r.title, createdAt: r.created_at }));
  }

  async addDislike(mediaId: number): Promise<void> {
    await this.db!.runAsync(
      'INSERT INTO dislike (media_id, created_at) VALUES (?, ?) ON CONFLICT(media_id) DO UPDATE SET created_at = excluded.created_at',
      [mediaId, new Date().toISOString()]
    );
  }

  async removeDislike(mediaId: number): Promise<void> {
    await this.db!.runAsync('DELETE FROM dislike WHERE media_id = ?', [mediaId]);
  }

  async getInterestTagBlacklist(): Promise<{ tag: string; tagType: string; createdAt: string }[]> {
    const rows = await this.db!.getAllAsync<{ tag: string; tag_type: string; created_at: string }>(
      `SELECT tag, tag_type, COALESCE(created_at, '') AS created_at FROM interest_tag_blacklist ORDER BY created_at DESC`
    );
    return rows.map((r) => ({ tag: r.tag, tagType: r.tag_type, createdAt: r.created_at }));
  }

  async addInterestTagBlacklist(tag: string, tagType: string): Promise<void> {
    await this.db!.runAsync(
      'INSERT INTO interest_tag_blacklist (tag, tag_type, created_at) VALUES (?, ?, ?) ON CONFLICT(tag, tag_type) DO UPDATE SET created_at = excluded.created_at',
      [tag, tagType, new Date().toISOString()]
    );
  }

  async removeInterestTagBlacklist(tag: string, tagType: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM interest_tag_blacklist WHERE tag = ? AND tag_type = ?', [tag, tagType]);
  }

  async createCollectTask(task: CollectTask): Promise<void> {
    await this.db!.runAsync(
      'INSERT INTO collect_task (id, task_id, source_code, source_name, type, status, current_page, total_pages, collected_count, failed_count, error_message, error_type, last_error_page, failed_pages, failed_items, created_at, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        task.id,
        task.taskId,
        task.sourceCode,
        task.sourceName,
        task.type,
        task.status,
        task.currentPage,
        task.totalPages,
        task.collectedCount,
        task.failedCount,
        task.errorMessage || null,
        task.errorType || null,
        task.lastErrorPage ?? null,
        task.failedPages || null,
        task.failedItems || null,
        task.createdAt,
        task.startedAt || null,
        task.completedAt || null,
      ]
    );
  }

  async getCollectTaskById(taskId: string): Promise<CollectTask | null> {
    const row = await this.readDb!.getFirstAsync<any>(
      'SELECT * FROM collect_task WHERE task_id = ?',
      [taskId]
    );
    if (!row) return null;
    return rowToCollectTask(row);
  }

  async getAllCollectTasks(): Promise<CollectTask[]> {
    const rows = await this.readDb!.getAllAsync<any>(
      'SELECT * FROM collect_task ORDER BY created_at DESC'
    );
    return rows.map(rowToCollectTask);
  }

  async getRunningTasksBySourceCode(sourceCode: string): Promise<CollectTask[]> {
    const rows = await this.readDb!.getAllAsync<any>(
      "SELECT * FROM collect_task WHERE source_code = ? AND status IN ('PENDING', 'RUNNING') ORDER BY created_at DESC",
      [sourceCode]
    );
    return rows.map(rowToCollectTask);
  }

  async updateCollectTask(taskId: string, updates: Partial<CollectTask>): Promise<void> {
    const sqlParts: string[] = [];
    const params: any[] = [];

    if (updates.status !== undefined) {
      sqlParts.push('status = ?');
      params.push(updates.status);
    }
    if (updates.currentPage !== undefined) {
      sqlParts.push('current_page = ?');
      params.push(updates.currentPage);
    }
    if (updates.totalPages !== undefined) {
      sqlParts.push('total_pages = ?');
      params.push(updates.totalPages);
    }
    if (updates.collectedCount !== undefined) {
      sqlParts.push('collected_count = ?');
      params.push(updates.collectedCount);
    }
    if (updates.failedCount !== undefined) {
      sqlParts.push('failed_count = ?');
      params.push(updates.failedCount);
    }
    if (updates.errorMessage !== undefined) {
      sqlParts.push('error_message = ?');
      params.push(updates.errorMessage);
    }
    if (updates.errorType !== undefined) {
      sqlParts.push('error_type = ?');
      params.push(updates.errorType);
    }
    if (updates.lastErrorPage !== undefined) {
      sqlParts.push('last_error_page = ?');
      params.push(updates.lastErrorPage);
    }
    if (updates.failedPages !== undefined) {
      sqlParts.push('failed_pages = ?');
      params.push(updates.failedPages);
    }
    if (updates.failedItems !== undefined) {
      sqlParts.push('failed_items = ?');
      params.push(updates.failedItems);
    }
    if (updates.startedAt !== undefined) {
      sqlParts.push('started_at = ?');
      params.push(updates.startedAt);
    }
    if (updates.completedAt !== undefined) {
      sqlParts.push('completed_at = ?');
      params.push(updates.completedAt);
    }

    if (sqlParts.length === 0) return;

    params.push(taskId);
    await this.db!.runAsync(`UPDATE collect_task SET ${sqlParts.join(', ')} WHERE task_id = ?`, params);

    if (updates.status && ['COMPLETED', 'FAILED', 'ABANDONED'].includes(updates.status)) {
      void this.persistCollectPerf(taskId).catch(() => {});
    }
  }

  private async persistCollectPerf(taskId: string): Promise<void> {
    try {
      const task = await this.getCollectTaskById(taskId);
      if (!task) return;
      const endAt = task.completedAt ?? new Date().toISOString();
      const elapsedMs = task.startedAt ? Date.parse(endAt) - Date.parse(task.startedAt) : 0;
      const file = new File(Paths.document, 'collect_perf.json');
      file.write(JSON.stringify({
        updatedAt: new Date().toISOString(),
        taskId: task.taskId,
        sourceCode: task.sourceCode,
        type: task.type,
        status: task.status,
        currentPage: task.currentPage,
        totalPages: task.totalPages,
        collected: task.collectedCount,
        failed: task.failedCount,
        elapsedMs,
        error: task.errorMessage || null,
      }, null, 2));
    } catch (err) {
      console.error('[CollectTask] 写 perf 文件失败:', err);
    }
  }

  async deleteCollectTask(taskId: string): Promise<void> {
    await this.db!.runAsync('DELETE FROM collect_task WHERE task_id = ?', [taskId]);
  }

  async deleteOldTasks(days: number): Promise<void> {
    const cutoff = resolveCollectTaskCutoff(days);
    if (cutoff === null) {
      await this.db!.runAsync('DELETE FROM collect_task');
      return;
    }
    await this.db!.runAsync('DELETE FROM collect_task WHERE created_at < ?', [cutoff]);
  }

  async resetStaleTasks(): Promise<number> {
    const now = new Date().toISOString();
    const result = await this.db!.runAsync(
      `UPDATE collect_task SET
         status = 'FAILED',
         error_message = ?,
         error_type = 'CANCELLED',
         completed_at = ?
       WHERE status IN ('PENDING', 'RUNNING')`,
      [INTERRUPTED_TASK_MESSAGE, now]
    );
    const affected = result?.changes ?? 0;
    return affected;
  }

  async createReprobeTask(task: CollectTask): Promise<void> {
    await this.db!.runAsync(
      'INSERT INTO collect_task (id, task_id, source_code, source_name, type, status, current_page, total_pages, collected_count, failed_count, probed_count, short_drama_count, long_drama_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        task.id,
        task.taskId,
        task.sourceCode,
        task.sourceName,
        task.type,
        task.status,
        task.currentPage,
        task.totalPages,
        task.collectedCount,
        task.failedCount,
        task.probedCount || 0,
        task.shortDramaCount || 0,
        task.longDramaCount || 0,
        task.createdAt,
      ]
    );
  }

  async updateReprobeTaskProgress(taskId: string, updates: {
    probedCount?: number;
    shortDramaCount?: number;
    longDramaCount?: number;
    currentPage?: number;
    totalPages?: number;
    collectedCount?: number;
    failedCount?: number;
    status?: string;
  }): Promise<void> {
    const sqlParts: string[] = [];
    const params: any[] = [];

    if (updates.probedCount !== undefined) {
      sqlParts.push('probed_count = ?');
      params.push(updates.probedCount);
    }
    if (updates.shortDramaCount !== undefined) {
      sqlParts.push('short_drama_count = ?');
      params.push(updates.shortDramaCount);
    }
    if (updates.longDramaCount !== undefined) {
      sqlParts.push('long_drama_count = ?');
      params.push(updates.longDramaCount);
    }
    // 复用采集列承载探测口径（单位「部」），使任务列表进度条与成功/失败列对 REPROBE 也是真值
    if (updates.currentPage !== undefined) {
      sqlParts.push('current_page = ?');
      params.push(updates.currentPage);
    }
    if (updates.totalPages !== undefined) {
      sqlParts.push('total_pages = ?');
      params.push(updates.totalPages);
    }
    if (updates.collectedCount !== undefined) {
      sqlParts.push('collected_count = ?');
      params.push(updates.collectedCount);
    }
    if (updates.failedCount !== undefined) {
      sqlParts.push('failed_count = ?');
      params.push(updates.failedCount);
    }
    if (updates.status !== undefined) {
      sqlParts.push('status = ?');
      params.push(updates.status);
    }

    if (sqlParts.length === 0) return;

    params.push(taskId);
    await this.db!.runAsync(`UPDATE collect_task SET ${sqlParts.join(', ')} WHERE task_id = ?`, params);
  }

  async getRunningReprobeTask(): Promise<CollectTask | null> {
    const row = await this.db!.getFirstAsync<any>(
      "SELECT * FROM collect_task WHERE type = 'REPROBE' AND status IN ('PENDING', 'RUNNING') ORDER BY created_at DESC LIMIT 1"
    );
    if (!row) return null;
    return rowToCollectTask(row);
  }

  async select<T>(sql: string, params?: any[]): Promise<T[]> {
    return this.db!.getAllAsync<T>(sql, params || []);
  }

  async selectOne<T>(sql: string, params?: any[]): Promise<T | null> {
    return this.db!.getFirstAsync<T>(sql, params || []);
  }

  async execute(sql: string, params?: any[]): Promise<void> {
    await this.db!.runAsync(sql, params || []);
  }

  /**
   * 关闭数据库连接（整库替换前调用）。
   *
   * 先 checkpoint 再依次关闭写/读连接，确保 WAL 落盘、文件句柄释放；
   * 之后原生侧才能安全地替换 movieapp.db 并删除 -wal/-shm。
   */
  async close(): Promise<void> {
    try {
      await this.db?.execAsync('PRAGMA wal_checkpoint(TRUNCATE);').catch(() => undefined);
    } catch {}
    try {
      await this.db?.closeAsync();
    } catch {}
    try {
      await this.readDb?.closeAsync();
    } catch {}
    this.db = null;
    this.readDb = null;
  }

  async withTransactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    const db = this.db!;
    if (this.txDepth > 0) return fn();
    const run = async (): Promise<T> => {
      this.txDepth++;
      try {
        let result!: T;
        await (db as any).withTransactionAsync(async () => {
          result = await fn();
        });
        return result;
      } finally {
        this.txDepth--;
      }
    };

    const prev = this.txQueue;
    let release!: () => void;
    this.txQueue = new Promise<void>((res) => { release = res; });
    try {
      return await prev.catch(() => {}).then(run);
    } finally {
      release();
    }
  }
}
