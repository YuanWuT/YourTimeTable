// 云端数据层。页面只调用这里的方法，不直接碰 cloud.database / cloud.storage。
// 所有方法返回 { data, error }，不 reject；error 统一带可展示的 message。
const { cloud } = require('./cloud');
const { createTableAccess } = require('./workbuddy-data-access');
const { DEFAULT_PERIODS, defaultTermStart, sortCourses, normalizePeriods, dedupeCourses, isSameCourseSlot } = require('./schedule');
const { NOTE_MAX_LENGTH } = require('./config');
const scopes = require('./scopes');

const COURSE_COLUMNS = [
    'id', 'title', 'teacher', 'location', 'day_of_week', 'period_no',
    'start_time', 'end_time', 'week_type', 'color', 'note', 'remind',
    'lead_minutes', 'role', 'scope_key', 'course_mode', 'effect_start', 'effect_end',
    'deleted', 'deleted_at', 'created_at', 'updated_at',
];
// 分享快照表列
const SHARE_COLUMNS = ['id', 'owner_id', 'owner_name', 'title', 'payload', 'course_count', 'expires_at', 'created_at'];
// 课程生效模式：term 整学期（默认，兼容所有老数据）、once 仅单次、range 日期范围
const COURSE_MODES = ['term', 'once', 'range'];
const PERIOD_COLUMNS = ['id', 'sort_no', 'label', 'start_time', 'end_time'];
const IMPORT_COLUMNS = ['id', 'source', 'file_name', 'storage_path', 'row_count', 'created_at'];

function clientError(error) {
    const message = error && typeof error.message === 'string' ? error.message : '网络异常，请稍后重试';
    return { code: 'CLIENT_EXCEPTION', message: message };
}

function ok(data) {
    return { data: data === undefined ? null : data, error: null };
}

function fail(error) {
    return { data: null, error: error || { code: 'UNKNOWN', message: '操作失败，请重试' } };
}

// 把归属校验条件叠加到 SDK 查询构造器上（只接受已知的课程列）。
function applyGuard(query, guard) {
    const allowed = ['role', 'scope_key', 'deleted'];
    if (!guard || typeof query.eq !== 'function') return query;
    let next = query;
    for (const key of Object.keys(guard)) {
        if (allowed.indexOf(key) >= 0 && guard[key] !== undefined) {
            next = next.eq(key, guard[key]);
        }
    }
    return next;
}

function int(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function text(value, fallback, limit) {
    const result = value === undefined || value === null ? fallback : String(value);
    return result.slice(0, limit || 120);
}

const ROLE_KEYS = ['student', 'parent', 'teacher'];
const WEEK_TYPES = ['all', 'odd', 'even'];
const COLOR_KEYS = ['blue', 'cyan', 'violet', 'amber', 'rose', 'green'];

// 日期统一存 YYYY-MM-DD。非法值一律存空串，避免云端出现脏日期影响排课。
function normalizeDateText(value) {
    const match = String(value === undefined || value === null ? '' : value).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!match) return '';
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return '';
    return match[1] + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d);
}

function courseToRow(course) {
    const row = {};
    const c = course || {};
    if (c.title !== undefined) row.title = text(c.title, '', 60).trim();
    if (c.teacher !== undefined) row.teacher = text(c.teacher, '', 60);
    if (c.location !== undefined) row.location = text(c.location, '', 80);
    if (c.day_of_week !== undefined) row.day_of_week = int(c.day_of_week, 1, 7, 1);
    if (c.period_no !== undefined) row.period_no = int(c.period_no, 0, 30, 0);
    if (c.start_time !== undefined) row.start_time = text(c.start_time, '08:00', 10);
    if (c.end_time !== undefined) row.end_time = text(c.end_time, '08:45', 10);
    if (c.week_type !== undefined) row.week_type = WEEK_TYPES.indexOf(c.week_type) >= 0 ? c.week_type : 'all';
    if (c.color !== undefined) row.color = COLOR_KEYS.indexOf(c.color) >= 0 ? c.color : 'blue';
    if (c.note !== undefined) row.note = text(c.note, '', NOTE_MAX_LENGTH);
    if (c.remind !== undefined) row.remind = Boolean(c.remind);
    if (c.lead_minutes !== undefined) row.lead_minutes = int(c.lead_minutes, 0, 180, 15);
    if (c.course_mode !== undefined) row.course_mode = COURSE_MODES.indexOf(c.course_mode) >= 0 ? c.course_mode : 'term';
    if (c.effect_start !== undefined) row.effect_start = normalizeDateText(c.effect_start);
    if (c.effect_end !== undefined) row.effect_end = normalizeDateText(c.effect_end);
    if (c.role !== undefined) row.role = ROLE_KEYS.indexOf(c.role) >= 0 ? c.role : 'student';
    if (c.scope_key !== undefined) row.scope_key = text(c.scope_key, '', 40);
    if (c.deleted !== undefined) row.deleted = Boolean(c.deleted);
    if (c.deleted_at !== undefined) row.deleted_at = c.deleted_at || null;
    if (c.updated_at !== undefined) row.updated_at = text(c.updated_at, '', 40);
    return row;
}

function courseFromRow(row) {
    const r = row || {};
    return {
        id: r.id,
        title: r.title || '',
        teacher: r.teacher || '',
        location: r.location || '',
        day_of_week: int(r.day_of_week, 1, 7, 1),
        period_no: int(r.period_no, 0, 30, 0),
        start_time: r.start_time || '08:00',
        end_time: r.end_time || '08:45',
        week_type: WEEK_TYPES.indexOf(r.week_type) >= 0 ? r.week_type : 'all',
        color: COLOR_KEYS.indexOf(r.color) >= 0 ? r.color : 'blue',
        note: r.note || '',
        // 用户要求：提醒默认关闭。老数据没有该列时 remind 为 undefined，
        // 必须视为 false；只有显式为 true 才打开，避免升级后老课表突然开始提醒。
        remind: r.remind === true,
        lead_minutes: int(r.lead_minutes, 0, 180, 15),
        course_mode: COURSE_MODES.indexOf(r.course_mode) >= 0 ? r.course_mode : 'term',
        effect_start: normalizeDateText(r.effect_start),
        effect_end: normalizeDateText(r.effect_end),
        role: ROLE_KEYS.indexOf(r.role) >= 0 ? r.role : 'student',
        scope_key: text(r.scope_key, '', 40),
        deleted: r.deleted === true,
        deleted_at: r.deleted_at || '',
        created_at: r.created_at || '',
        updated_at: r.updated_at || '',
    };
}

function periodToRow(period) {
    const row = {};
    const p = period || {};
    if (p.sort_no !== undefined) row.sort_no = int(p.sort_no, 0, 99, 0);
    if (p.label !== undefined) row.label = text(p.label, '', 30);
    if (p.start_time !== undefined) row.start_time = text(p.start_time, '08:00', 10);
    if (p.end_time !== undefined) row.end_time = text(p.end_time, '08:45', 10);
    return row;
}

function periodFromRow(row) {
    const r = row || {};
    return {
        id: r.id,
        sort_no: int(r.sort_no, 0, 99, 0),
        label: r.label || '',
        start_time: r.start_time || '08:00',
        end_time: r.end_time || '08:45',
    };
}

function importToRow(record) {
    const row = {};
    const r = record || {};
    if (r.source !== undefined) row.source = text(r.source, 'manual', 20);
    if (r.file_name !== undefined) row.file_name = text(r.file_name, '', 120);
    if (r.storage_path !== undefined) row.storage_path = text(r.storage_path, '', 300);
    if (r.row_count !== undefined) row.row_count = int(r.row_count, 0, 100000, 0);
    return row;
}

const coursesAccess = createTableAccess(cloud, {
    table: 'courses',
    columns: COURSE_COLUMNS,
    fromRow: courseFromRow,
    toRow: courseToRow,
    orderBy: { column: 'day_of_week', ascending: true },
});

const periodsAccess = createTableAccess(cloud, {
    table: 'periods',
    columns: PERIOD_COLUMNS,
    fromRow: periodFromRow,
    toRow: periodToRow,
    orderBy: { column: 'sort_no', ascending: true },
});

const importsAccess = createTableAccess(cloud, {
    table: 'imports',
    columns: IMPORT_COLUMNS,
    orderBy: { column: 'created_at', ascending: false },
});

function settingsFromRow(row) {
    const r = row || {};
    return {
        id: r.id,
        role: ROLE_KEYS.indexOf(r.role) >= 0 ? r.role : 'student',
        nickname: r.nickname || '',
        avatar_url: r.avatar_url || '',
        term_start: r.term_start || defaultTermStart(),
        parity_base: r.parity_base || '',
        // 与课程级提醒一致：未显式开启的默认关闭
        remind_enabled: r.remind_enabled === true,
        default_lead: int(r.default_lead, 0, 180, 15),
        subscribe_state: r.subscribe_state || '',
        // 孩子 / 班级配置以 JSON 字符串存云端，解析统一交给 utils/scopes.js
        children: r.children || '[]',
        classes: r.classes || '[]',
        active_scope: r.active_scope || '',
        created_at: r.created_at || '',
        updated_at: r.updated_at || '',
    };
}

function settingsToRow(patch) {
    const row = {};
    const p = patch || {};
    if (p.role !== undefined) row.role = ROLE_KEYS.indexOf(p.role) >= 0 ? p.role : 'student';
    if (p.nickname !== undefined) row.nickname = text(p.nickname, '', 60);
    if (p.avatar_url !== undefined) row.avatar_url = text(p.avatar_url, '', 300);
    if (p.term_start !== undefined) row.term_start = text(p.term_start, defaultTermStart(), 10);
    if (p.parity_base !== undefined) row.parity_base = text(p.parity_base, '', 10);
    if (p.remind_enabled !== undefined) row.remind_enabled = Boolean(p.remind_enabled);
    if (p.default_lead !== undefined) row.default_lead = int(p.default_lead, 0, 180, 15);
    if (p.subscribe_state !== undefined) row.subscribe_state = text(p.subscribe_state, '', 1000);
    // 上限 20 个 scope、每字段有长度限制，留 50000 足够，截断会破坏 JSON 结构
    if (p.children !== undefined) row.children = text(p.children, '[]', 50000);
    if (p.classes !== undefined) row.classes = text(p.classes, '[]', 50000);
    if (p.active_scope !== undefined) row.active_scope = text(p.active_scope, '', 40);
    return row;
}

async function getSettings() {
    try {
        // 不用 maybeSingle()：多设备并发首写可能产生多行，maybeSingle 会直接抛错，
        // 导致设置永久无法读写。取最早一行，既稳定又可自愈。
        const result = await cloud.database.from('app_settings').select('*')
            .order('created_at', { ascending: true }).limit(2);
        if (!result) {
            return fail({ code: 'UNKNOWN_RESPONSE', message: '云服务返回异常，请稍后重试' });
        }
        if (result.error) return fail(result.error);
        const rows = Array.isArray(result.data) ? result.data : [];
        return ok(rows.length > 0 ? settingsFromRow(rows[0]) : null);
    } catch (error) {
        return fail(clientError(error));
    }
}

// read-modify-write 不是原子操作：快速连点开关 / 日期会互相覆盖。
// 用串行队列保证每次写入都基于上一次写完的最新值。
let settingsWriteQueue = Promise.resolve();

function saveSettings(patch) {
    const run = async () => {
        const result = await saveSettingsOnce(patch);
        // 写入成功后统一刷新全局身份，让 currentRole/scopeForRole 立即看到新值。
        // 页面里的手动赋值因此只是冗余兜底，不再遗漏。
        if (!result.error && result.data) {
            try {
                getApp().globalData.settings = result.data;
            } catch (error) {
                // 单元测试环境没有 getApp
            }
        }
        return result;
    };
    const result = settingsWriteQueue.then(run, run);
    settingsWriteQueue = result.catch(() => null);
    return result;
}

// 乐观锁冲突重试次数：另一台设备刚改过时，用最新行重放本次 patch。
const SETTINGS_RETRY_LIMIT = 2;

async function saveSettingsOnce(patch, attempt) {
    const round = Number(attempt) || 0;
    try {
        const current = await getSettings();
        if (current.error) return current;
        const row = settingsToRow(patch);
        if (Object.keys(row).length === 0) return current;
        row.updated_at = new Date().toISOString();
        if (current.data && current.data.id) {
            // updated_at 作为版本条件：0 行命中说明另一台设备已改过这一行，
            // 不能静默 last-write-wins，重读后重试。
            const result = await cloud.database
                .from('app_settings')
                .update(row)
                .eq('id', current.data.id)
                .eq('updated_at', current.data.updated_at)
                .select();
            if (result && result.error) return fail(result.error);
            if (result && result.data && result.data.length > 0) {
                return ok(settingsFromRow(result.data[0]));
            }
            if (round < SETTINGS_RETRY_LIMIT) return saveSettingsOnce(patch, round + 1);
            return fail({
                code: 'WRITE_CONFLICT',
                message: '设置已在另一台设备更新，请重新打开本页后再试',
            });
        }
        const result = await cloud.database.from('app_settings').insert(row).select();
        if (result && result.error) return fail(result.error);
        if (result && result.data && result.data.length > 0) {
            return ok(settingsFromRow(result.data[0]));
        }
        // 首写冲突（另一台设备刚插入）：重读后会走 update 分支，不再产生第二行。
        if (round < SETTINGS_RETRY_LIMIT) return saveSettingsOnce(patch, round + 1);
        return fail({ code: 'WRITE_BLOCKED', message: '没有保存成功，请检查登录状态' });
    } catch (error) {
        return fail(clientError(error));
    }
}

async function ensureSettings() {
    const current = await getSettings();
    if (current.error) return current;
    if (current.data) return current;
    return saveSettings({ role: 'student', term_start: defaultTermStart(), remind_enabled: false, default_lead: 15 });
}

// 页面加载时先同步一次身份到全局，保证后续 listCourses / createCourse 用对角色。
async function syncSettings() {
    const result = await ensureSettings();
    if (!result.error && result.data) {
        try {
            getApp().globalData.settings = result.data;
        } catch (error) {
            // 单元测试环境没有 getApp，忽略
        }
    }
    return result;
}

// 当前身份以全局设置为准；页面切换身份后先更新 globalData.settings 再拉取课程。
function currentRole() {
    try {
        const settings = getApp().globalData.settings;
        if (settings && ROLE_KEYS.indexOf(settings.role) >= 0) return settings.role;
    } catch (error) {
        // 单元测试或页面尚未初始化时退回默认身份
    }
    return 'student';
}

// 家长 / 老师的课表还要按「当前孩子 / 班级」再过滤一层。
// 全局设置尚未同步时不能贸然过滤（否则会把老课表全部藏起来），
// 此时返回空列表视图，scopes.belongsTo 会放行所有课程。
function scopeForRole(role) {
    try {
        const settings = getApp().globalData.settings;
        if (settings && settings.role === role) return scopes.scopeOf(settings);
    } catch (error) {
        // 单元测试环境没有 getApp
    }
    return scopes.scopeOf({ role: role });
}

function currentScope() {
    return scopeForRole(currentRole());
}

async function listCourses(role, options) {
    const wanted = ROLE_KEYS.indexOf(role) >= 0 ? role : currentRole();
    const active = options && options.scope ? options.scope : scopeForRole(wanted);
    // 角色与删除态下推到云端查询：既避免拉取其它身份的数据，也减少传输量。
    // 归属（scope_key）不能下推——老数据 scope_key='' 要认领给第一个孩子/班级，
    // 老师在「全部班级」下要看全部归属，这两条只能由 belongsTo 在客户端判断。
    const result = await coursesAccess.list({ role: wanted, deleted: false });
    if (result.error) return result;
    const visible = (result.data || []).filter(item => scopes.belongsTo(item, active));
    return ok(sortCourses(visible));
}

// 回收站按身份查看全部已删除课程，不再按孩子 / 班级过滤：
// 误删后无论当前在看哪个孩子，都能找回，恢复后课程仍保留原归属。
async function listDeletedCourses(role) {
    const wanted = ROLE_KEYS.indexOf(role) >= 0 ? role : currentRole();
    const result = await coursesAccess.list({ role: wanted, deleted: true });
    if (result.error) return result;
    return ok(sortCourses(result.data || []));
}

// 写入归属校验：只能改当前身份、当前归属下、处于预期删除态的记录。
// 「全部班级」是查看模式，编辑时以课程自带的 scope_key 为准，不能用第一个班级覆盖。
function courseGuard(patch, expectDeleted) {
    const guard = { role: currentRole(), deleted: expectDeleted === true };
    const scopeKey = patch && patch.scope_key;
    if (typeof scopeKey === 'string' && scopeKey !== '') guard.scope_key = scopeKey;
    return guard;
}

function createCourse(payload) {
    const source = payload || {};
    const role = ROLE_KEYS.indexOf(source.role) >= 0 ? source.role : currentRole();
    const row = Object.assign({}, source, {
        role: role,
        scope_key: source.scope_key !== undefined
            ? source.scope_key
            : scopes.defaultWriteKey(scopeForRole(role)),
        deleted: false,
        deleted_at: null,
    });
    return coursesAccess.create(row);
}

// 更新课程：带 updated_at 乐观锁，另一台设备刚改过时重读重试。
// 先取当前行拿版本号（也用于归属校验），多一次读换取多端并发不静默覆盖。
async function updateCourse(id, patch, attempt) {
    const round = Number(attempt) || 0;
    const guard = courseGuard(patch, false);
    const current = await coursesAccess.list({ id: id });
    let version = null;
    if (!current.error && current.data.length === 1 && current.data[0]) {
        version = current.data[0].updated_at || null;
        // 用课程真实归属覆盖页面传来的 scope_key，避免「全部班级」视图下误判归属
        if (version) guard.scope_key = current.data[0].scope_key || '';
    }
    // 写入新版本号，否则后续更新的版本条件永远匹配旧值，乐观锁形同虚设。
    const nextPatch = Object.assign({}, patch, { updated_at: new Date().toISOString() });
    const result = await coursesAccess.update(id, nextPatch, guard, version);
    if (result.error && result.error.code === 'WRITE_CONFLICT' && round < 2) {
        return updateCourse(id, patch, round + 1);
    }
    return result;
}

// 删除改为软删除：课程进入「已删除的课程」，可随时恢复，避免误删后重新录入。
function removeCourse(id) {
    return coursesAccess.update(id, {
        deleted: true,
        deleted_at: new Date().toISOString(),
    }, courseGuard(null, false));
}

// 批量勾选删除：一次请求软删除多条，仍然走 RLS，只影响当前用户自己的课程。
async function removeCourses(ids) {
    // 页面里用 String 存选中态，写回数据库前还原成数值 id，避免 bigint 与文本比较失败
    const list = (ids || [])
        .map(id => {
            const n = Number(id);
            return Number.isFinite(n) && String(n) === String(id) ? n : id;
        })
        .filter(id => id !== undefined && id !== null && String(id).trim() !== '');
    if (list.length === 0) return ok(0);
    try {
        const stamp = new Date().toISOString();
        // 带上当前身份与未删除态：切身份后在途的批量删除不会误伤别的角色 / 归属
        const guard = courseGuard(null, false);
        const builder = cloud.database.from('courses').update({
            deleted: true,
            deleted_at: stamp,
            updated_at: stamp,
        });
        if (typeof builder.in !== 'function') {
            // 兼容不支持 in 过滤的旧版 SDK：逐条软删除，行为一致
            let count = 0;
            for (let i = 0; i < list.length; i += 1) {
                const one = await coursesAccess.update(list[i], { deleted: true, deleted_at: stamp }, guard);
                if (one.error) return one;
                count += 1;
            }
            return ok(count);
        }
        const result = await applyGuard(builder.in('id', list), guard).select('id');
        if (result.error) return fail(result.error);
        return ok((result.data || []).length);
    } catch (error) {
        return fail(clientError(error));
    }
}

// 批量开关课程提醒。只改 remind 一个字段，带当前身份 guard，
// 切身份 / 切归属后在途的请求不会误改别的角色或班级。
async function setCoursesRemind(ids, enabled) {
    const list = (ids || [])
        .map(id => {
            const n = Number(id);
            return Number.isFinite(n) && String(n) === String(id) ? n : id;
        })
        .filter(id => id !== undefined && id !== null && String(id).trim() !== '');
    if (list.length === 0) return ok(0);
    try {
        const patch = { remind: Boolean(enabled), updated_at: new Date().toISOString() };
        const guard = courseGuard(null, false);
        const builder = cloud.database.from('courses').update(patch);
        if (typeof builder.in !== 'function') {
            let count = 0;
            for (let i = 0; i < list.length; i += 1) {
                const one = await coursesAccess.update(list[i], patch, guard);
                if (one.error) return one;
                count += 1;
            }
            return ok(count);
        }
        const result = await applyGuard(builder.in('id', list), guard).select('id');
        if (result.error) return fail(result.error);
        return ok((result.data || []).length);
    } catch (error) {
        return fail(clientError(error));
    }
}

// 删除一个孩子 / 班级时，把它名下的课程移进「已删除的课程」而不是留成孤儿。
// includeLegacy=true 用于删第一个 scope：老数据 scope_key 为空，原本也认领在它名下。
async function removeCoursesByScope(role, scopeKey, includeLegacy) {
    const keys = [String(scopeKey || '')];
    if (includeLegacy) keys.push('');
    try {
        const stamp = new Date().toISOString();
        const builder = cloud.database.from('courses')
            .update({ deleted: true, deleted_at: stamp, updated_at: stamp })
            .eq('role', role)
            .eq('deleted', false);
        if (typeof builder.in === 'function') {
            const result = await builder.in('scope_key', keys).select('id');
            if (result.error) return fail(result.error);
            // 把 stamp 与 keys 随结果返回，供调用方在归属写入失败时精确回滚
            return ok({ count: (result.data || []).length, stamp: stamp, keys: keys });
        }
        // 旧版 SDK 没有 in 过滤：拉回本用户课程后逐条软删除
        const all = await coursesAccess.list({ role: role, deleted: false });
        if (all.error) return all;
        const ids = (all.data || [])
            .filter(item => keys.indexOf(String(item.scope_key || '')) >= 0)
            .map(item => item.id);
        const changed = await removeCourses(ids);
        if (changed.error) return changed;
        return ok({ count: changed.data || 0, stamp: stamp, keys: keys });
    } catch (error) {
        return fail(clientError(error));
    }
}

// 删除归属的补偿动作：只恢复带有指定 stamp 的课程，避免误恢复用户之后又删的课。
async function restoreCoursesByScope(role, stamp, keys) {
    if (!stamp || !Array.isArray(keys) || keys.length === 0) return ok(0);
    try {
        const builder = cloud.database.from('courses')
            .update({ deleted: false, deleted_at: null, updated_at: new Date().toISOString() })
            .eq('role', role)
            .eq('deleted', true)
            .eq('deleted_at', stamp);
        if (typeof builder.in !== 'function') {
            const all = await coursesAccess.list({ role: role, deleted: true });
            if (all.error) return all;
            const ids = (all.data || [])
                .filter(item => item.deleted_at === stamp && keys.indexOf(String(item.scope_key || '')) >= 0)
                .map(item => item.id);
            let count = 0;
            for (let i = 0; i < ids.length; i += 1) {
                const one = await coursesAccess.update(ids[i], { deleted: false, deleted_at: null }, courseGuard(null, true));
                if (one.error) return one;
                count += 1;
            }
            return ok(count);
        }
        const result = await builder.in('scope_key', keys).select('id');
        if (result.error) return fail(result.error);
        return ok((result.data || []).length);
    } catch (error) {
        return fail(clientError(error));
    }
}

function restoreCourse(id) {
    // 从回收站恢复：只校验当前身份，不校验归属——误删后无论当前在看哪个
    // 孩子 / 班级都要能找回，恢复后仍保留课程原归属。
    return coursesAccess.update(id, { deleted: false, deleted_at: null }, courseGuard(null, true));
}

function purgeCourse(id) {
    return coursesAccess.remove(id, courseGuard(null, true));
}

async function createCoursesBatch(list) {
    try {
        const role = currentRole();
        const scope = scopeForRole(role);
        const rows = dedupeCourses(list || []).map(item => {
            const source = item || {};
            return courseToRow(Object.assign({}, source, {
                role: ROLE_KEYS.indexOf(source.role) >= 0 ? source.role : role,
                scope_key: source.scope_key !== undefined
                    ? source.scope_key
                    : scopes.defaultWriteKey(scope),
                deleted: false,
                deleted_at: null,
            }));
        }).filter(row => row.title);
        if (rows.length === 0) {
            return fail({ code: 'INVALID_PAYLOAD', message: '没有可导入的课程' });
        }

        // 幂等兜底：写入前按当前身份 + 未删除课程再核对一次。
        // 页面层虽然查过一遍，但请求超时后重试时页面那次查询已经过期；
        // 这里用服务端真实数据过滤，避免同一批课被整批写入两次。
        // 只跟相同归属比对：不同班级同一时间上同一门课是两节真实的课。
        const existing = await coursesAccess.list({ role: role, deleted: false });
        if (existing.error) return existing;
        const fresh = rows.filter(row => !existing.data.some(old => (
            String(old.scope_key || '') === String(row.scope_key || '')
            && isSameCourseSlot(old, row)
        )));
        if (fresh.length === 0) {
            return ok([]);
        }

        const result = await cloud.database
            .from('courses')
            .insert(fresh)
            .select(COURSE_COLUMNS.join(','));
        if (result.error) return fail(result.error);
        if (!result.data || result.data.length === 0) {
            return fail({ code: 'WRITE_BLOCKED', message: '没有课程写入成功，请检查登录状态后重试' });
        }
        return ok(result.data.map(courseFromRow));
    } catch (error) {
        return fail(clientError(error));
    }
}

// 纯读：只返回当前节次，查不到就如实返回空列表，不做任何写入。
// replacePeriods 回读必须用这个函数——否则「删空节次」会被回读悄悄重建默认 10 节。
async function listPeriodsRaw() {
    const result = await periodsAccess.list();
    if (result.error) return result;
    return ok(normalizePeriods(result.data || []));
}

async function listPeriods() {
    const result = await periodsAccess.list();
    if (result.error) return result;
    const data = result.data || [];
    if (data.length > 0) return ok(normalizePeriods(data));
    // 首次使用：写入一套可手动修改的默认作息，之后完全由用户编辑。
    // 写入失败必须如实返回 error：以前返回 10 节「假数据」会让页面以为已保存，
    // 云端其实一行都没有，后续 replacePeriods 还会重复创建。
    const rows = DEFAULT_PERIODS.map((period, index) => periodToRow(Object.assign({ sort_no: index + 1 }, period)));
    try {
        const inserted = await cloud.database.from('periods').insert(rows).select(PERIOD_COLUMNS.join(','));
        if (inserted.error) return fail(inserted.error);
        if (!inserted.data || inserted.data.length === 0) {
            return fail({ code: 'WRITE_BLOCKED', message: '作息时间没有保存成功，请检查登录状态后重试' });
        }
        return ok(normalizePeriods(inserted.data));
    } catch (error) {
        return fail(clientError(error));
    }
}

function idOf(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && String(n) === String(value) ? n : value;
}

// 节次数减少后，原本排在「第 7~10 节」的课程 period_no 会越界，
// slotIndexFor 只能把它们硬塞进最后一节，看起来像几节课挤在一起。
// 保存作息时把这些课程统一收敛到最后一节的标准时间，保证课表与作息一致。
async function clampCoursePeriods(periods) {
    const maxNo = (periods || []).length;
    if (maxNo < 1) return ok(0);
    let result;
    try {
        result = await coursesAccess.list({ deleted: false });
    } catch (error) {
        return fail(clientError(error));
    }
    if (!result) return fail({ code: 'UNKNOWN_RESPONSE', message: '云服务返回异常，请稍后重试' });
    if (result.error) return fail(result.error);
    const last = periods[maxNo - 1];
    // 收敛作息是全局动作，要覆盖所有身份 / 归属的越界课程，不能按当前身份过滤。
    const ids = (result.data || [])
        .filter(item => Number(item.period_no) > maxNo)
        .map(item => idOf(item.id))
        .filter(id => id !== null);
    if (ids.length === 0) return ok(0);
    const patch = {
        period_no: maxNo,
        start_time: last.start_time,
        end_time: last.end_time,
    };
    try {
        const builder = cloud.database.from('courses').update(patch);
        if (typeof builder.in === 'function') {
            const updated = await builder.in('id', ids).select('id');
            if (updated && updated.error) return fail(updated.error);
            return ok((updated && updated.data || []).length);
        }
        let count = 0;
        for (let i = 0; i < ids.length; i += 1) {
            const one = await coursesAccess.update(ids[i], patch);
            if (one.error) return one;
            count += 1;
        }
        return ok(count);
    } catch (error) {
        return fail(clientError(error));
    }
}

// 作息保存是多条写入：设置页连续点「新增 / 删除 / 快捷设节数」时，
// 两次替换若交叉执行会留下半套节次，这里统一串行。
let periodsWriteQueue = Promise.resolve();

function replacePeriods(list) {
    const run = () => replacePeriodsOnce(list);
    const result = periodsWriteQueue.then(run, run);
    periodsWriteQueue = result.catch(() => null);
    return result;
}

async function replacePeriodsOnce(list) {
    try {
        const current = await periodsAccess.list();
        if (current.error) return current;
        const existing = current.data || [];
        // 统一用字符串比较：云端 id 可能是数字，也可能被序列化成字符串，
        // 类型不一致会把「刚更新过的行」误判成待删除行。
        const keepIds = [];
        const errors = [];
        for (let i = 0; i < (list || []).length; i += 1) {
            const item = list[i];
            const row = periodToRow(Object.assign({}, item, { sort_no: i + 1 }));
            const id = idOf(item.id);
            if (id !== null) {
                const updated = await periodsAccess.update(id, row);
                if (updated.error) {
                    // 这一行可能已被另一台设备 / 上一次替换删掉：按新行补建，
                    // 避免整套作息缺一节，也避免把陈旧 id 报成保存失败。
                    const rebuilt = await periodsAccess.create(row);
                    if (rebuilt.error) errors.push(rebuilt.error);
                    else if (rebuilt.data && rebuilt.data.id !== undefined) keepIds.push(String(idOf(rebuilt.data.id)));
                } else {
                    keepIds.push(String(id));
                }
            } else {
                const created = await periodsAccess.create(row);
                if (created.error) errors.push(created.error);
                else if (created.data && created.data.id !== undefined) keepIds.push(String(idOf(created.data.id)));
            }
        }
        const removed = existing.filter(item => keepIds.indexOf(String(item.id)) < 0);
        for (let i = 0; i < removed.length; i += 1) {
            const deleted = await periodsAccess.remove(removed[i].id);
            if (deleted.error) errors.push(deleted.error);
        }
        // 不中途 return：尽量把整套作息写完再如实报错，避免留下半套数据
        // 回读必须用纯读版本：删空节次时不能悄悄重建默认作息。
        const saved = await listPeriodsRaw();
        if (!saved.error) {
            const clamped = await clampCoursePeriods(saved.data || []);
            if (clamped && clamped.error) errors.push(clamped.error);
        }
        if (errors.length > 0) {
            return fail({
                code: 'PARTIAL_SAVE',
                message: '有 ' + errors.length + ' 个节次没保存成功（'
                    + ((errors[0] && errors[0].message) || '请重试') + '），请重新打开本页核对',
            });
        }
        return saved;
    } catch (error) {
        return fail(clientError(error));
    }
}

function createImport(record) {
    return importsAccess.create(record);
}

// 导入记录会越积越多：首屏只取最近 100 条，避免每次进页面都拉全表。
async function listImports(limit) {
    try {
        let query = cloud.database.from('imports')
            .select(IMPORT_COLUMNS.join(','))
            .order('created_at', { ascending: false });
        if (typeof query.limit === 'function') {
            query = query.limit(Math.min(200, Math.max(1, Number(limit) || 100)));
        }
        const result = await query;
        if (result && result.error) return fail(result.error);
        return ok((result && Array.isArray(result.data)) ? result.data : []);
    } catch (error) {
        return fail(clientError(error));
    }
}

// 把导入的原始文件存到当前用户自己的云存储目录，供日后追溯。
// 用内容哈希做确定性文件名 + upsert：同一文件重试会覆盖同一对象，不会堆积副本。
function hashBuffer(buffer) {
    let h = 2166136261;
    const bytes = buffer && buffer.length ? buffer : [];
    for (let i = 0; i < bytes.length; i += 1) {
        h ^= bytes[i];
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

// 导出当前用户的全部数据（4 张表）。RLS 保证只返回本人记录。
async function exportAllData() {
    try {
        const [settings, courses, periods, imports] = await Promise.all([
            getSettings(),
            coursesAccess.list({ deleted: false }),
            periodsAccess.list(),
            listImports(200),
        ]);
        const problem = [settings, courses, periods, imports].find(item => item && item.error);
        if (problem) return fail(problem.error);
        return ok({
            exported_at: new Date().toISOString(),
            app: '你的课程表',
            settings: settings.data || null,
            courses: courses.data || [],
            periods: periods.data || [],
            imports: imports.data || [],
        });
    } catch (error) {
        return fail(clientError(error));
    }
}

// 删除全部业务数据，供「注销账号」使用。逐表删除，返回各表删除数量与错误。
// 注意：删除后不可恢复，调用方必须先做二次确认。
async function deleteAllData(session) {
    try {
        const tables = ['courses', 'periods', 'imports', 'app_settings'];
        const counts = {};
        const errors = [];
        for (let t = 0; t < tables.length; t += 1) {
            const table = tables[t];
            let removed = 0;
            // 分批删除，避免单次请求过大；每批最多 200 条。
            for (let batch = 0; batch < 50; batch += 1) {
                const listed = await cloud.database.from(table).select('id').limit(200);
                if (listed && listed.error) { errors.push(listed.error); break; }
                const ids = ((listed && listed.data) || []).map(row => row.id);
                if (ids.length === 0) break;
                const deleted = await cloud.database.from(table).delete().in('id', ids).select('id');
                if (!deleted || deleted.error) {
                    errors.push((deleted && deleted.error) || { message: '云服务返回异常，请稍后重试' });
                    break;
                }
                removed += (deleted.data || []).length;
                if ((deleted.data || []).length < ids.length) break;
            }
            counts[table] = removed;
        }
        // 分享快照表是「公开读 + 仅作者写」，不能套用上面那套无 owner 过滤的
        // select('id')：那样会把别人的分享也列出来。必须按 owner_id 收窄到本人，
        // 服务端 RLS 会再兜一层「仅作者可删」，双重保证不误删他人快照。
        // 注销后这些快照不应再被 token 访问到，故一并清理；失败不阻断主流程。
        if (session && session.user && session.user.id) {
            try {
                let shareRemoved = 0;
                for (let batch = 0; batch < 50; batch += 1) {
                    const listed = await cloud.database.from('course_shares')
                        .select('id').eq('owner_id', session.user.id).limit(200);
                    if (listed && listed.error) { errors.push(listed.error); break; }
                    const ids = ((listed && listed.data) || []).map(row => row.id);
                    if (ids.length === 0) break;
                    const deleted = await cloud.database.from('course_shares')
                        .delete().eq('owner_id', session.user.id).in('id', ids).select('id');
                    if (!deleted || deleted.error) {
                        errors.push((deleted && deleted.error) || { message: '分享快照清理异常' });
                        break;
                    }
                    shareRemoved += (deleted.data || []).length;
                    if ((deleted.data || []).length < ids.length) break;
                }
                counts.course_shares = shareRemoved;
            } catch (error) {
                errors.push(clientError(error));
            }
        }
        // 本机保存的「参考课表」副本也一并清除，避免注销后本机仍残留好友分享的课程。
        try {
            if (typeof wx !== 'undefined' && wx.removeStorageSync) wx.removeStorageSync(REFERENCE_KEY);
            referenceMemoryCache = [];
        } catch (error) {
            // 本机存储清理失败不影响云端注销结果
        }
        // 清理该用户的导入文件（云存储私有目录）。list/remove 失败不阻断数据库删除，
        // 但要如实回报，便于用户知晓残留。
        let filesRemoved = 0;
        if (session && session.user && session.user.id && cloud.storage && typeof cloud.storage.list === 'function') {
            try {
                const prefix = cloud.storage.userPath(session.user.id, 'imports/');
                const listed = await cloud.storage.list(prefix);
                const paths = ((listed && listed.data) || []).map(file => file.path).filter(Boolean);
                if (paths.length > 0 && typeof cloud.storage.remove === 'function') {
                    const removed = await cloud.storage.remove(paths);
                    if (!removed || removed.error) {
                        errors.push((removed && removed.error) || { message: '文件清理异常' });
                    } else {
                        filesRemoved = (removed.data || []).length;
                    }
                }
            } catch (error) {
                errors.push(clientError(error));
            }
        }
        return ok({ counts: counts, filesRemoved: filesRemoved, errors: errors });
    } catch (error) {
        return fail(clientError(error));
    }
}

async function uploadImportFile(tempPath, extension, contentType, session) {
    try {
        if (!session || !session.user || !session.user.id) {
            return fail({ code: 'UNAUTHENTICATED', message: '请先登录后再上传' });
        }
        const fs = wx.getFileSystemManager();
        const buffer = fs.readFileSync(tempPath);
        const safeExt = /^[a-z0-9]{1,8}$/i.test(extension) ? extension : 'bin';
        const path = cloud.storage.userPath(
            session.user.id,
            'imports/' + hashBuffer(buffer) + '.' + safeExt,
        );
        const result = await cloud.storage.upload(path, buffer, { contentType: contentType, upsert: true });
        if (result.error) return fail(result.error);
        return ok(path);
    } catch (error) {
        return fail(clientError(error));
    }
}

// ---------- 课程分享快照 ----------
// 分享的是课程「模板」：只保留业务字段，去掉 id / 归属 / 删除标记，
// 好友导入时写入自己的身份与归属，不会带过来原作者的孩子 / 班级信息。
function sharePayload(courses) {
    return (courses || [])
        .filter(course => course && !course.deleted)
        .map(course => {
            const row = courseToRow(course);
            delete row.role;
            delete row.scope_key;
            delete row.deleted;
            delete row.deleted_at;
            delete row.updated_at;
            // 提醒属于个人偏好，不作为模板内容传给好友
            delete row.remind;
            delete row.lead_minutes;
            return row;
        })
        .filter(row => row.title);
}

function makeShareToken() {
    // wx.getRandomValues 的 success 是异步回调，无法在这里同步取到结果；
    // 原来那次调用会被下面的随机数覆盖，属于无效代码，直接删掉避免误导。
    // 16 字节随机值配合服务端 30 天过期与 RLS，足以作为分享 token。
    const bytes = new Uint8Array(16);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return Array.prototype.slice.call(bytes).map(b => (b + 256).toString(36).padStart(2, '0')).join('');
}

// 创建分享快照，返回 token（用于拼分享路径）。默认 30 天有效。
async function createCourseShare(courses, title, session) {
    try {
        if (!session || !session.user || !session.user.id) {
            return fail({ code: 'UNAUTHENTICATED', message: '请先登录后再分享' });
        }
        const payload = sharePayload(courses);
        if (payload.length === 0) return fail({ code: 'EMPTY', message: '没有可分享的课程' });
        const id = makeShareToken();
        const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
        const result = await cloud.database.from('course_shares').insert({
            id: id,
            owner_name: session.user.name || '',
            title: String(title || '课程表模板').slice(0, 60),
            payload: JSON.stringify(payload),
            course_count: payload.length,
            expires_at: expires,
        }).select(SHARE_COLUMNS.join(','));
        if (result.error) return fail(result.error);
        return ok({ token: id, count: payload.length });
    } catch (error) {
        return fail(clientError(error));
    }
}

// 读取分享快照。RLS 只允许读未过期的行，这里再校验一次防止脏数据。
async function getCourseShare(token) {
    try {
        const key = String(token || '').trim();
        if (!/^[0-9a-z]{20,40}$/.test(key)) return fail({ code: 'INVALID_TOKEN', message: '分享链接无效' });
        const result = await cloud.database.from('course_shares')
            .select(SHARE_COLUMNS.join(','))
            .eq('id', key);
        if (result && result.error) return fail(result.error);
        const rows = Array.isArray(result && result.data) ? result.data : [];
        const row = rows[0];
        if (!row) return fail({ code: 'NOT_FOUND', message: '分享已失效或已被作者删除' });
        // RLS 只放行未过期行，但注释承诺「这里再校验一次」却一直没做；
        // 一旦策略被改动或出现脏数据，过期分享仍会被读出，补上服务端时间校验。
        const expires = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
        if (Number.isFinite(expires) && expires <= Date.now()) {
            return fail({ code: 'EXPIRED', message: '分享已过期，请让作者重新分享' });
        }
        let payload = [];
        try { payload = JSON.parse(row.payload || '[]'); } catch (e) { payload = []; }
        const courses = (Array.isArray(payload) ? payload : []).map(item => courseFromRow(item));
        return ok({
            token: row.id,
            title: row.title,
            ownerName: row.owner_name || '',
            count: courses.length,
            courses: courses,
        });
    } catch (error) {
        return fail(clientError(error));
    }
}

// ===== 参考课表（好友分享后「仅查看、不覆盖自己课表」的副本）=====
// 只存本机，不写云端 courses 表：既不会和自己的课混在一起，也完全不需要云端建表迁移。
// wx 存储不可用时（如单测环境）用模块内变量兜底，保证方法永不抛异常。
const REFERENCE_KEY = 'reference_timetables_v1';
let referenceMemoryCache = [];

function readReferences() {
    try {
        if (typeof wx !== 'undefined' && wx.getStorageSync) {
            const raw = wx.getStorageSync(REFERENCE_KEY);
            // 返回副本：调用方改名 / 删除时改动临时数组，不会污染内存缓存与本地存储
            if (Array.isArray(raw)) return raw.slice();
        }
    } catch (error) {
        // 读取失败时用内存缓存兜底，不让页面白屏
    }
    return referenceMemoryCache.slice();
}

function writeReferences(list) {
    const rows = Array.isArray(list) ? list : [];
    referenceMemoryCache = rows.slice();
    try {
        if (typeof wx !== 'undefined' && wx.setStorageSync) wx.setStorageSync(REFERENCE_KEY, rows);
    } catch (error) {
        // 存储写满 / 隐私模式禁用时用内存兜底
    }
    return rows;
}

function listReferences() {
    const rows = readReferences().map(item => {
        const row = item || {};
        return {
            id: row.id,
            name: row.name || '未命名课表',
            ownerName: row.ownerName || '',
            courseCount: Array.isArray(row.courses) ? row.courses.length : 0,
            createdAt: row.createdAt || '',
        };
    });
    rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return ok(rows);
}

function getReference(id) {
    const key = String(id || '');
    const row = readReferences().find(item => item && String(item.id) === key);
    if (!row) return fail({ code: 'NOT_FOUND', message: '参考课表不存在或已被删除' });
    return ok(row);
}

function saveReference(input) {
    const source = input || {};
    const courses = Array.isArray(source.courses) ? source.courses : [];
    if (courses.length === 0) return fail({ code: 'EMPTY', message: '没有可保存的课程' });
    const rows = readReferences();
    const now = new Date().toISOString();
    const row = {
        id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        name: text(source.name, '好友的课程表', 40).trim() || '好友的课程表',
        ownerName: text(source.ownerName, '', 40),
        createdAt: now,
        // 只留课程模板字段，不携带任何个人归属 / 提醒偏好
        courses: courses.map(course => {
            const c = course || {};
            return {
                title: text(c.title, '', 60),
                teacher: text(c.teacher, '', 60),
                location: text(c.location, '', 80),
                day_of_week: int(c.day_of_week, 1, 7, 1),
                period_no: int(c.period_no, 0, 30, 0),
                start_time: text(c.start_time, '08:00', 10),
                end_time: text(c.end_time, '08:45', 10),
                week_type: WEEK_TYPES.indexOf(c.week_type) >= 0 ? c.week_type : 'all',
                color: COLOR_KEYS.indexOf(c.color) >= 0 ? c.color : 'blue',
                note: text(c.note, '', NOTE_MAX_LENGTH),
                course_mode: COURSE_MODES.indexOf(c.course_mode) >= 0 ? c.course_mode : 'term',
                effect_start: normalizeDateText(c.effect_start),
                effect_end: normalizeDateText(c.effect_end),
            };
        }).filter(item => item.title),
    };
    rows.unshift(row);
    writeReferences(rows);
    return ok(row);
}

function removeReference(id) {
    const key = String(id || '');
    const rows = readReferences().filter(item => !(item && String(item.id) === key));
    writeReferences(rows);
    return ok(true);
}

function renameReference(id, name) {
    const key = String(id || '');
    const nextName = text(name, '', 40).trim();
    if (!nextName) return fail({ code: 'INVALID_NAME', message: '名称不能为空' });
    const rows = readReferences();
    const target = rows.find(item => item && String(item.id) === key);
    if (!target) return fail({ code: 'NOT_FOUND', message: '参考课表不存在或已被删除' });
    target.name = nextName;
    writeReferences(rows);
    return ok(nextName);
}

module.exports = {
    courseToRow,
    courseFromRow,
    getSettings,
    saveSettings,
    ensureSettings,
    syncSettings,
    currentRole,
    currentScope,
    scopeForRole,
    listCourses,
    listDeletedCourses,
    createCourse,
    updateCourse,
    removeCourse,
    removeCourses,
    setCoursesRemind,
    removeCoursesByScope,
    restoreCoursesByScope,
    restoreCourse,
    purgeCourse,
    createCoursesBatch,
    listPeriods,
    listPeriodsRaw,
    replacePeriods,
    createImport,
    listImports,
    uploadImportFile,
    createCourseShare,
    getCourseShare,
    listReferences,
    getReference,
    saveReference,
    removeReference,
    renameReference,
    exportAllData,
    deleteAllData,
};
