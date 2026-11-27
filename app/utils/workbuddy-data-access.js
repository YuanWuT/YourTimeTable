// 小程序数据访问资产：只处理数据读写；owner 由服务端 DEFAULT auth.uid() 与 RLS 决定；0 行命中视为失败；认证与本地迁移不在此文件。

const TABLE_NAME_RE = /^[a-z_][a-z0-9_]*$/;

const NOT_FOUND_OR_FORBIDDEN_ERROR = {
    code: 'NOT_FOUND_OR_FORBIDDEN',
    message: '没有保存成功，这条记录可能已被删除或无权修改',
};

const INVALID_ID_ERROR = {
    code: 'INVALID_ID',
    message: '缺少记录 id',
};

const INVALID_PAYLOAD_ERROR = {
    code: 'INVALID_PAYLOAD',
    message: '没有可提交的字段',
};

// SDK 异常时可能 resolve(null/undefined)。以前会把空响应当成「没有数据」或
// 「删除成功」，弱网下会误触发默认作息写入、空课表等错误行为，必须显式报错。
const UNKNOWN_RESPONSE_ERROR = {
    code: 'UNKNOWN_RESPONSE',
    message: '云服务返回异常，请稍后重试',
};

// 把调用方传入的等值过滤条件叠加到查询构造器上。
// 只允许白名单列名，防止外部拼进任意查询参数。
function applyFilters(query, filters, allowedColumns) {
    let next = query;
    if (!filters || typeof filters !== 'object') return next;
    for (const key of Object.keys(filters)) {
        const value = filters[key];
        if (value === undefined || allowedColumns.indexOf(key) < 0) continue;
        if (typeof next.eq !== 'function') continue;
        next = next.eq(key, value);
    }
    return next;
}

function identity(value) {
    return value;
}

// toRow 的结果必须是至少含一个字段的普通对象，否则不发请求：
// 空对象或 undefined 提交上去只会得到含糊的服务端报错。
function hasWritableFields(row) {
    return row !== null && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length > 0;
}

function clientException(error) {
    const message = error && typeof error === 'object' && typeof error.message === 'string'
        ? error.message
        : '';
    return { data: null, error: { code: 'CLIENT_EXCEPTION', message } };
}

function asRows(data) {
    return Array.isArray(data) ? data : [];
}

function invalidId(id) {
    if (typeof id === 'string') return id.trim() === '';
    if (typeof id === 'number') return !Number.isFinite(id);
    return true;
}

function mustBeTableName(table) {
    if (typeof table !== 'string' || !TABLE_NAME_RE.test(table)) {
        throw new TypeError('table 必须是合法表名');
    }
}

function mustBeColumns(columns) {
    if (!Array.isArray(columns) || columns.length === 0) {
        throw new TypeError('columns 不能为空');
    }
    for (const column of columns) {
        if (typeof column !== 'string' || column.trim() === '') {
            throw new TypeError('columns 必须是非空字符串数组');
        }
    }
}

async function safely(executor) {
    try {
        return await executor();
    } catch (error) {
        return clientException(error);
    }
}

function createTableAccess(cloud, options) {
    const config = options || {};
    const { table, columns, fromRow = identity, toRow = identity, orderBy } = config;

    mustBeTableName(table);
    mustBeColumns(columns);
    if (!cloud || !cloud.database || typeof cloud.database.from !== 'function') {
        throw new TypeError('cloud 必须是 createMiniProgramWorkBuddyCloud 返回的客户端（需要 cloud.database.from）');
    }

    const selectedColumns = columns.join(',');
    const from = () => cloud.database.from(table);

    return {
        // filters 可传等值条件（如 { role: 'teacher', deleted: false }），在服务端收窄结果：
        // 既减少传输，也避免把其它身份 / 归属的数据下发到客户端再过滤。
        list(filters, options) {
            return safely(async () => {
                let query = from().select(selectedColumns);
                query = applyFilters(query, filters, columns);
                if (options && Number.isFinite(Number(options.limit)) && typeof query.limit === 'function') {
                    query = query.limit(Math.max(1, Number(options.limit)));
                }
                if (orderBy && typeof orderBy.column === 'string' && orderBy.column.trim() !== '') {
                    query = query.order(orderBy.column, { ascending: orderBy.ascending !== false });
                }
                const result = await query;
                if (!result) return { data: [], error: UNKNOWN_RESPONSE_ERROR };
                return {
                    data: asRows(result.data).map(fromRow),
                    error: result.error || null,
                };
            });
        },

        create(payload) {
            return safely(async () => {
                const row = toRow(payload);
                if (!hasWritableFields(row)) {
                    return { data: null, error: INVALID_PAYLOAD_ERROR };
                }
                const result = await from()
                    .insert(row)
                    .select(selectedColumns);
                const rows = asRows(result && result.data);
                // insert 成功但 select 回 0 行（权限 / RLS 拦截）不能当成「已保存」
                if (rows.length === 0) {
                    return {
                        data: null,
                        error: (result && result.error) ? result.error : NOT_FOUND_OR_FORBIDDEN_ERROR,
                    };
                }
                return { data: fromRow(rows[0]), error: null };
            });
        },

        // guard 是「归属校验条件」，叠加在 id 之后：只要记录的角色/归属/删除态与
        // 调用方预期不符就 0 行命中，避免切身份后在途请求改写到别的归属上。
        update(id, patch, guard, expectedVersion) {
            if (invalidId(id)) {
                return Promise.resolve({ data: null, error: INVALID_ID_ERROR });
            }
            return safely(async () => {
                const row = toRow(patch);
                if (!hasWritableFields(row)) {
                    return { data: null, error: INVALID_PAYLOAD_ERROR };
                }
                let query = from().update(row).eq('id', id);
                query = applyFilters(query, guard, columns);
                if (expectedVersion && typeof query.eq === 'function') {
                    query = query.eq('updated_at', expectedVersion);
                }
                const result = await query.select(selectedColumns);
                if (!result) return { data: null, error: UNKNOWN_RESPONSE_ERROR };
                const rows = asRows(result.data);
                if (result.error) return { data: null, error: result.error };
                if (rows.length === 0) {
                    if (expectedVersion) {
                        return {
                            data: null,
                            error: { code: 'WRITE_CONFLICT', message: '这条课程刚在另一台设备修改过，请刷新后重试' },
                        };
                    }
                    return { data: null, error: NOT_FOUND_OR_FORBIDDEN_ERROR };
                }
                return { data: fromRow(rows[0]), error: null };
            });
        },

        remove(id, guard) {
            if (invalidId(id)) {
                return Promise.resolve({ data: null, error: INVALID_ID_ERROR });
            }
            return safely(async () => {
                let query = from().delete().eq('id', id);
                query = applyFilters(query, guard, columns);
                const result = await query.select(selectedColumns);
                if (!result) return { data: null, error: UNKNOWN_RESPONSE_ERROR };
                const rows = asRows(result.data);
                if (result.error) return { data: null, error: result.error };
                if (rows.length === 0) {
                    return { data: null, error: NOT_FOUND_OR_FORBIDDEN_ERROR };
                }
                return { data: { removed: rows.length }, error: null };
            });
        },
    };
}

module.exports = { createTableAccess };
