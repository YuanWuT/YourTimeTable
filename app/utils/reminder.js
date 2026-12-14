// 上课提醒：微信订阅消息授权 + 手机日历提醒（真实系统通知）。
// 说明：微信订阅消息的「定时推送」需要服务端定时发送能力，小程序端负责授权与保存订阅状态；
// 手机日历提醒由端上直接写入系统日历，可立即生效，作为可用的本地提醒通道。
const { SUBSCRIBE_TEMPLATE_IDS } = require('./config');
const { addDays, dayOfWeek, parityOf, timeToMinutes, courseActiveOnDate, parseDate, formatDate } = require('./schedule');

function templatesReady() {
    return SUBSCRIBE_TEMPLATE_IDS.length > 0;
}

function requestSubscribe() {
    if (!templatesReady()) {
        return Promise.resolve({
            data: null,
            error: {
                code: 'NOT_CONFIGURED',
                message: '微信订阅消息暂未开放，可使用手机日历提醒。',
            },
        });
    }
    return new Promise((resolve) => {
        if (typeof wx.requestSubscribeMessage !== 'function') {
            resolve({ data: null, error: { code: 'UNSUPPORTED', message: '当前环境不支持微信订阅消息，请在微信客户端内使用' } });
            return;
        }
        wx.requestSubscribeMessage({
            tmplIds: SUBSCRIBE_TEMPLATE_IDS,
            success(result) {
                const accepted = SUBSCRIBE_TEMPLATE_IDS.filter(id => result && result[id] === 'accept');
                resolve({
                    data: { raw: result || {}, accepted: accepted, allAccepted: accepted.length === SUBSCRIBE_TEMPLATE_IDS.length },
                    error: null,
                });
            },
            fail(error) {
                resolve({ data: null, error: { code: 'SUBSCRIBE_FAILED', message: (error && error.errMsg) || '订阅授权未完成' } });
            },
        });
    });
}

function occurrenceAt(date, time) {
    const minutes = timeToMinutes(time);
    const start = minutes < 0 ? 480 : minutes;
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), Math.floor(start / 60), start % 60, 0);
}

function seconds(date) {
    return Math.floor(date.getTime() / 1000);
}

// 把截止日期（YYYY-MM-DD）换成当天 23:59:59 的时间戳，
// 作为 repeatEndTime：重复事件到这一天之后就不再响铃。
function repeatEndOf(endDate) {
    const day = parseDate(endDate);
    if (!day) return 0;
    return seconds(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59));
}

// 规范化同步截止日期：合法 YYYY-MM-DD 且不在今天之前才生效，否则返回空表示不限。
function normalizeEndDate(value, now) {
    const day = parseDate(value);
    if (!day) return '';
    const today = now || new Date();
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return day.getTime() >= t.getTime() ? formatDate(day) : '';
}

// 找到某节课下一次真正会上的时间点（最多向后找 16 周）
// endDate：同步截止日期（含）。用户可设「同步到本学期末」，避免每周重复事件无限延伸到几年后。
function nextOccurrences(course, termStart, count, endDate) {
    const now = new Date();
    const result = [];
    const targetDay = Number(course.day_of_week) || 1;
    const type = course.week_type || 'all';
    const limit = endDate ? parseDate(endDate) : null;
    // 单次 / 日期范围按日期生效，周次不参与筛选；老数据里可能残留 odd/even，
    // 若不跳过单双周判断，日期范围内的课会在「不对的周」被漏掉提醒。
    const dated = course.course_mode === 'once' || course.course_mode === 'range';
    for (let i = 0; i < 112 && result.length < count; i += 1) {
        const date = addDays(now, i);
        // 超过同步截止日期就不再生成；截止日当天最后一节课仍保留。
        if (limit && date.getTime() > limit.getTime()) break;
        if (dayOfWeek(date) !== targetDay) continue;
        // 单次 / 日期范围课程只在生效日期内生成提醒，避免过期课程还弹通知
        if (!courseActiveOnDate(course, date)) continue;
        const parity = parityOf(date, termStart);
        if (!dated && type !== 'all' && type !== parity) continue;
        const start = occurrenceAt(date, course.start_time);
        if (start.getTime() <= now.getTime()) continue;
        const endMinutes = timeToMinutes(course.end_time);
        const end = new Date(start.getTime() + Math.max(10, (endMinutes < 0 ? timeToMinutes(course.start_time) + 45 : endMinutes) - timeToMinutes(course.start_time)) * 60000);
        result.push({ start: start, end: end });
    }
    return result;
}

function calendarPayload(course, start, end, leadMinutes, now) {
    const lead = Math.max(0, Number(leadMinutes) || 0);
    const alarmAt = start.getTime() - lead * 60 * 1000;
    const reference = now ? now.getTime() : Date.now();
    // 关键：如果算出来的提醒时刻已经过去（例如 11:36 同步 11:40 的课、提前 5 分钟），
    // 系统日历不会补发已经过期的提醒，用户这次就完全收不到通知。
    // 降级为「上课时刻提醒」（alarmOffset=0），保证临近上课时至少响一次。
    const offset = alarmAt <= reference ? 0 : lead * 60;
    return {
        title: '上课提醒 · ' + course.title,
        startTime: seconds(start),
        endTime: seconds(end),
        allDay: false,
        alarm: true,
        alarmOffset: offset,
        // 统计用：是否因提醒时刻已过而降级，便于提示用户
        _alarmAdjusted: offset !== lead * 60,
        description: (course.teacher ? course.teacher + ' · ' : '')
            + (course.course_mode === 'once' ? '单次'
                : course.course_mode === 'range' ? '日期范围'
                    : course.week_type === 'all' ? '每周' : course.week_type === 'odd' ? '仅单周' : '仅双周')
            + '课程',
        location: course.location || '',
    };
}

function callCalendar(method, payload) {
    return new Promise((resolve) => {
        if (typeof wx[method] !== 'function') {
            resolve(false);
            return;
        }
        wx[method](Object.assign({}, payload, {
            success: () => resolve(true),
            fail: () => resolve(false),
        }));
    });
}

// 查询系统日历写入权限：true 已授权 / false 已拒绝 / null 未询问。
// 已拒绝时 addPhoneCalendar 会静默 fail，必须显式引导用户去「设置」里打开。
function calendarAuthorized() {
    return new Promise((resolve) => {
        if (typeof wx.getSetting !== 'function') {
            resolve(null);
            return;
        }
        wx.getSetting({
            success(res) {
                const value = res && res.authSetting && res.authSetting['scope.addPhoneCalendar'];
                resolve(value === true ? true : value === false ? false : null);
            },
            fail() { resolve(null); },
        });
    });
}

// 主动申请日历写入权限，避免用户点了「确认写入」后得到 0 条却不知道原因。
// 必须在点击调用栈内调用，返回的 Promise 只用于更新提示，不需要在后续回调里写日历。
function authorizeCalendar() {
    return new Promise((resolve) => {
        if (typeof wx.authorize !== 'function') {
            resolve(false);
            return;
        }
        wx.authorize({
            scope: 'scope.addPhoneCalendar',
            success: () => resolve(true),
            fail: () => resolve(false),
        });
    });
}

async function syncCalendar(courses, termStart, defaultLead, endDate) {
    if (!courses || courses.length === 0) {
        return { data: { added: 0, skipped: 0 }, error: { code: 'EMPTY', message: '还没有课程，先添加课程再同步日历' } };
    }
    if (typeof wx.addPhoneRepeatCalendar !== 'function') {
        return { data: null, error: { code: 'UNSUPPORTED', message: '当前微信版本不支持日历提醒，请升级微信后重试' } };
    }
    const tasks = [];
    const now = new Date();
    // 同步截止日期：让每周重复事件在学期末自动停止，避免写进几年后的日历。
    const end = normalizeEndDate(endDate, now);
    const repeatEnd = end ? repeatEndOf(end) : 0;
    let skipped = 0;
    let skippedByEnd = 0;
    let alarmAdjusted = 0;
    courses.forEach((course) => {
        // 只有用户显式开启提醒的课程才写入系统日历。全局开关与单课开关
        // 都由调用方保证，这里只负责「已经决定要提醒」的课程。
        if (course.remind !== true) {
            skipped += 1;
            return;
        }
        const lead = Number(course.lead_minutes);
        const leadMinutes = Number.isFinite(lead) ? lead : (Number(defaultLead) || 15);
        // 单次 / 日期范围课程即使选了「每周」，也绝不能写成无限重复事件，
        // 否则一次性的课会在之后每一周都响铃（上一版就漏了这一层）。
        const dated = course.course_mode === 'once' || course.course_mode === 'range';
        if (course.week_type === 'all' && !dated) {
            // 取两次：第一次若因临近上课导致「提前提醒」时刻已过，只把这一次降级为
            // 上课时刻响铃；重复事件从第二次开始，仍保留原来的提前量。
            // 否则降级会作用于整条重复事件，之后每周都变成上课时刻才响。
            const list = nextOccurrences(course, termStart, 2, end);
            if (list.length === 0) {
                if (end) skippedByEnd += 1; else skipped += 1;
                return;
            }
            // repeatEndTime 让重复事件到截止日自动停止；不设截止时保持原行为（一直重复）。
            const repeatExtra = repeatEnd ? { repeatInterval: 'week', repeatEndTime: repeatEnd } : { repeatInterval: 'week' };
            const firstPayload = calendarPayload(course, list[0].start, list[0].end, leadMinutes, now);
            if (firstPayload._alarmAdjusted) {
                delete firstPayload._alarmAdjusted;
                tasks.push(callCalendar('addPhoneCalendar', firstPayload));
                alarmAdjusted += 1;
                if (list[1]) {
                    const repeatPayload = calendarPayload(course, list[1].start, list[1].end, leadMinutes, now);
                    delete repeatPayload._alarmAdjusted;
                    tasks.push(callCalendar('addPhoneRepeatCalendar', Object.assign(
                        repeatPayload,
                        repeatExtra,
                    )));
                }
            } else {
                delete firstPayload._alarmAdjusted;
                tasks.push(callCalendar('addPhoneRepeatCalendar', Object.assign(
                    firstPayload,
                    repeatExtra,
                )));
            }
        } else {
            // 系统日历只支持按周重复，单/双周课程改为写入未来 6 次单次事件，避免错周误提醒。
            // 日期范围课程写满整个生效区间（受总数 40 上限约束），到期后自然不再响铃。
            const wanted = course.course_mode === 'range' ? 40 : 6;
            const list = nextOccurrences(course, termStart, wanted, end);
            if (list.length === 0) {
                if (end) skippedByEnd += 1; else skipped += 1;
                return;
            }
            list.forEach((item) => {
                const payload = calendarPayload(course, item.start, item.end, leadMinutes, now);
                if (payload._alarmAdjusted) alarmAdjusted += 1;
                delete payload._alarmAdjusted;
                tasks.push(callCalendar('addPhoneCalendar', payload));
            });
        }
    });
    if (tasks.length === 0) {
        // 全部被截止日期拦下时，优先给出「截止日期太早」的提示，
        // 不能误报成「没开提醒」——用户明明开了，只是设的截止日太近。
        const onlyByEnd = skippedByEnd > 0 && skipped === 0;
        return {
            data: { added: 0, skipped: skipped, skippedByEnd: skippedByEnd, endDate: end },
            error: onlyByEnd ? {
                code: 'ALL_SKIPPED_BY_END',
                message: '你设置的同步截止日期是 ' + end + '，这些课程在此之后才上课，没有写入日历。请到设置里把截止日期改晚，或设为不限后重新同步。',
            } : {
                code: 'NO_COURSE_REMIND',
                message: '没有开启提醒的课程。请打开单节课的「上课提醒」开关，或在首页批量开提醒后再同步',
            },
        };
    }
    const limited = tasks.slice(0, 40);
    // 所有日历 API 都在同一次点击的同步调用栈里发起，满足「仅在点击行为时调用」的限制
    const results = await Promise.all(limited);
    const added = results.filter(Boolean).length;
    return {
        data: {
            added: added,
            failed: results.length - added,
            skipped: skipped,
            skippedByEnd: skippedByEnd,
            endDate: end,
            truncated: tasks.length > limited.length,
            alarmAdjusted: alarmAdjusted,
        },
        error: null,
    };
}

module.exports = {
    templatesReady,
    requestSubscribe,
    syncCalendar,
    calendarAuthorized,
    authorizeCalendar,
    normalizeEndDate,
    repeatEndOf,
};
