const Session = require('../../utils/session');
const store = require('../../utils/store');
const reminder = require('../../utils/reminder');
const S = require('../../utils/schedule');

const LEAD_OPTIONS = [0, 5, 10, 15, 20, 30, 45, 60];
const PERIOD_COUNT_OPTIONS = [4, 5, 6, 7, 8, 10, 12];
// 同步截止日期存本机：日历本来就写在这台手机的系统日历里，换设备需要重新同步。
// 不占用云端字段，避免改数据库表。
const CALENDAR_END_KEY = 'calendar_sync_end_date_v1';

// 时间用「小时 / 分钟」两列滑动选择，跟课程编辑页一致，不再手动填冒号。
const HOURS = [];
const MINUTES = [];
for (let h = 0; h < 24; h += 1) HOURS.push(S.pad2(h));
for (let m = 0; m < 60; m += 1) MINUTES.push(S.pad2(m));
const TIME_RANGE = [HOURS, MINUTES];

function timeParts(value) {
    const normalized = S.normalizeTime(value) || '08:00';
    const pieces = normalized.split(':');
    return [Number(pieces[0]), Number(pieces[1])];
}

// 每个节次带上 picker 需要的时/分列，展示与取值都从同一个来源推导。
function decoratePeriods(list) {
    return (list || []).map(item => {
        const row = Object.assign({}, item);
        row.startParts = timeParts(row.start_time);
        row.endParts = timeParts(row.end_time);
        return row;
    });
}

// 截止日期展示文案：空 = 不限；有值 = 精确到当天，并提示重复事件到那天为止。
function endLabel(value) {
    return value ? '同步到 ' + value + '（含当天，之后不再提醒）' : '不限（每周重复会一直延续）';
}

function readCalendarEnd() {
    try {
        return reminder.normalizeEndDate(wx.getStorageSync(CALENDAR_END_KEY), new Date());
    } catch (error) {
        return '';
    }
}

function writeCalendarEnd(value) {
    try {
        if (value) wx.setStorageSync(CALENDAR_END_KEY, value);
        else wx.removeStorageSync(CALENDAR_END_KEY);
    } catch (error) {
        // 隐私模式 / 存储写满时仅影响本机记忆，不阻断同步本身
    }
}

// 写云端前去掉仅供界面使用的列，避免把多余字段带进数据库。
function plainPeriods(list) {
    return (list || []).map(item => {
        const row = Object.assign({}, item);
        delete row.startParts;
        delete row.endParts;
        return row;
    });
}

// 选完开始 / 结束时间后，若结束不再晚于开始，自动补一节课时长，
// 避免出现 17:00–08:45 这种无效区间。
function applyPeriodTime(list, index, field, picked) {
    const periods = (list || []).map(item => Object.assign({}, item));
    const row = periods[index];
    if (!row) return { periods: periods, changed: false };
    const hour = Math.min(23, Math.max(0, Number(picked[0]) || 0));
    const minute = Math.min(59, Math.max(0, Number(picked[1]) || 0));
    row[field] = S.pad2(hour) + ':' + S.pad2(minute);
    let changed = false;
    if (S.timeToMinutes(row.end_time) <= S.timeToMinutes(row.start_time)) {
        const next = Math.min(23 * 60 + 59, S.timeToMinutes(row.start_time) + 45);
        row.end_time = S.pad2(Math.floor(next / 60)) + ':' + S.pad2(next % 60);
        changed = true;
    }
    return { periods: decoratePeriods(periods), changed: changed };
}

Page({
    data: {
        authState: 'checking',
        loading: true,
        saving: false,
        errorText: '',
        today: S.formatDate(new Date()),
        savingSettings: false,
        termStart: '',
        periods: [],
        remindEnabled: true,
        leadIndex: 3,
        leadLabels: LEAD_OPTIONS.map(value => value === 0 ? '上课时提醒' : '提前 ' + value + ' 分钟'),
        templatesReady: false,
        subscribeStatus: '未开启',
        courseCount: 0,
        remindCourseCount: 0,
        calendarBusy: false,
        calendarConfirm: false,
        calendarAuthDenied: false,
        // 同步截止日期：空表示不限（按原行为一直重复）；用户可设为学期末，避免几年后的提醒
        calendarEndDate: '',
        calendarEndText: '不限（每周重复会一直延续）',
        deleteCalendarConfirm: false,
        periodCountOptions: PERIOD_COUNT_OPTIONS,
        periodCountLabels: PERIOD_COUNT_OPTIONS.map(n => n + ' 节'),
        periodCountIndex: 3,
        timeRange: TIME_RANGE,
        // 课程时间不在节次内时，给出可直接应用的节次调整建议
        periodSuggestions: [],
        suggestionBusy: false,
        unmatchedCount: 0,
    },

    onLoad(options) {
        // 从「我的」页点作息节次统计进来时，直接定位到作息节次卡片
        this.focusPeriods = Boolean(options && options.focus === 'periods');
    },

    onShow() {
        // 多个 onShow 并发时只保留最新一次：旧请求带的是过期身份 / 数据，
        // 后完成会覆盖新结果。用代次令牌让过期请求在回写前自动丢弃。
        this.restore();
    },

    async restore() {
        // 去重：上一次 restore 未完成时跳过本次，避免并发 onShow 的旧结果
        // 覆盖新身份 / 新数据。加载完成后数据已是最新，跳过不会丢刷新。
        if (this._restoreBusy) return;
        this._restoreBusy = true;
        try {
            await this.doRestore();
        } finally {
            this._restoreBusy = false;
        }
    },

    async doRestore() {
        this.setData({ authState: 'checking', loading: true });
        const result = await getApp().ensureSession();
        const sessionState = Session.statusOf(result);
        if (sessionState === 'error') {
            this.setData({ authState: 'signed-in', loading: false, errorText: Session.errorMessage(result) });
            return;
        }
        if (sessionState === 'signed-out') {
            getApp().resetSession();
            this.setData({ authState: 'signed-out', loading: false });
            return;
        }
        this.setData({ authState: 'signed-in' });
        await this.load();
    },

    async load() {
        this.setData({ loading: true, errorText: '' });
        const settingsResult = await store.syncSettings();
        if (settingsResult.error) {
            this.setData({ loading: false, errorText: settingsResult.error.message || '加载设置失败' });
            return;
        }
        const settings = settingsResult.data;
        const results = await Promise.all([
            store.listPeriods(),
            store.listCourses(settings.role),
        ]);
        const problem = results.find(item => item && item.error);
        if (problem) {
            this.setData({ loading: false, errorText: problem.error.message || '加载设置失败' });
            return;
        }
        const periods = results[0].data || [];
        const courses = results[1].data || [];
        this.settings = settings;
        this.courses = courses;
        const remindCourseCount = courses.filter(course => course.remind === true).length;
        const calendarAuthDenied = (await reminder.calendarAuthorized()) === false;
        const calendarEndDate = readCalendarEnd();
        let subscribeStatus = '未开启';
        try {
            const state = settings.subscribe_state ? JSON.parse(settings.subscribe_state) : null;
            if (state && state.accepted && state.accepted.length > 0) subscribeStatus = '已授权（' + state.accepted.length + ' 个模板）';
            else if (state) subscribeStatus = '曾授权，可重新开启';
        } catch (error) {
            subscribeStatus = '未开启';
        }
        // 真实数据里出现过 9 节作息、非标准提前量；选项里没有时动态补进去，
        // 否则 indexOf 返回 -1 被兜成第 0 项，界面会显示一个跟云端不一致的值。
        const leadValue = Number(settings.default_lead);
        const leadOptions = LEAD_OPTIONS.slice();
        if (leadOptions.indexOf(leadValue) < 0) {
            leadOptions.push(leadValue);
            leadOptions.sort((a, b) => a - b);
        }
        const countOptions = PERIOD_COUNT_OPTIONS.slice();
        if (countOptions.indexOf(periods.length) < 0) {
            countOptions.push(periods.length);
            countOptions.sort((a, b) => a - b);
        }
        this.setData({
            loading: false,
            errorText: '',
            termStart: settings.term_start,
            periods: decoratePeriods(periods),
            remindEnabled: settings.remind_enabled,
            leadOptions: leadOptions,
            leadLabels: leadOptions.map(value => value === 0 ? '上课时提醒' : '提前 ' + value + ' 分钟'),
            leadIndex: Math.max(0, leadOptions.indexOf(leadValue)),
            templatesReady: reminder.templatesReady(),
            subscribeStatus: subscribeStatus,
            courseCount: courses.length,
            remindCourseCount: remindCourseCount,
            calendarAuthDenied: calendarAuthDenied,
            calendarEndDate: calendarEndDate,
            calendarEndText: endLabel(calendarEndDate),
            periodCountOptions: countOptions,
            periodCountLabels: countOptions.map(n => n + ' 节'),
            periodCountIndex: Math.max(0, countOptions.indexOf(periods.length)),
            unmatchedCount: S.unmatchedCourses(courses, periods).length,
            periodSuggestions: S.buildPeriodSuggestions(courses, periods),
        });
        if (this.focusPeriods) {
            this.focusPeriods = false;
            this.scrollTimer = setTimeout(() => {
                if (typeof wx.pageScrollTo === 'function') {
                    wx.pageScrollTo({ selector: '#periods-card', duration: 300 });
                }
            }, 120);
        }
    },

    // 节次变动后重新计算建议：应用一条后，其他建议可能已失效或不再需要
    refreshPeriodSuggestions(periods) {
        const slots = periods || this.data.periods || [];
        const courses = this.courses || [];
        this.setData({
            unmatchedCount: S.unmatchedCourses(courses, slots).length,
            periodSuggestions: S.buildPeriodSuggestions(courses, slots),
        });
    },

    async applySuggestion(event) {
        if (this.data.suggestionBusy || this.data.saving) return;
        const index = Number(event.currentTarget.dataset.index);
        const item = (this.data.periodSuggestions || [])[index];
        if (!item || (item.type !== 'adjust' && item.type !== 'add')) return;
        if (item.type === 'add' && (this.data.periods || []).length >= 16) {
            wx.showToast({ title: '最多 16 个节次', icon: 'none' });
            return;
        }
        const detail = item.type === 'add'
            ? '新增一个节次，时间设为 ' + item.newText + '，可让 ' + item.count + ' 节课归位。课程不会被删除。'
            : '把「' + item.periodLabel + '」从 ' + item.oldText + ' 改为 ' + item.newText
                + '，可让 ' + item.count + ' 节课归位。课程不会被删除。'
                + (item.hint ? '\n注意：' + item.hint + '。' : '');
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '应用节次调整建议？',
                content: detail,
                confirmText: '应用',
                cancelText: '取消',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        const periods = (this.data.periods || []).map(row => Object.assign({}, row));
        let successText = '已调整节次';
        if (item.type === 'add') {
            periods.push({
                id: null,
                sort_no: periods.length + 1,
                label: '第 ' + (periods.length + 1) + ' 节',
                start_time: item.newStart,
                end_time: item.newEnd,
            });
            successText = '已新增节次';
        } else {
            const row = periods[item.index];
            if (!row) return;
            periods[item.index] = Object.assign({}, row, {
                start_time: item.newStart,
                end_time: item.newEnd,
            });
        }
        this.setData({ suggestionBusy: true });
        try {
            await this.persistPeriods(periods, successText);
        } finally {
            this.setData({ suggestionBusy: false });
        }
    },

    snapshot() {
        return {
            termStart: this.data.termStart,
            remindEnabled: this.data.remindEnabled,
            leadIndex: this.data.leadIndex,
        };
    },

    async saveSettings(patch, before) {
        // 快照必须由调用方在乐观更新「之前」取，否则回滚到的是已经改过的值
        const snapshot = before || this.snapshot();
        // 不因 savingSettings 丢弃本次修改：调用方已把新值乐观写入 UI，
        // 这里若直接 return，界面与云端会永久不一致。store.saveSettings
        // 内部已有串行队列，直接排队即可；计数仅用于展示「保存中」。
        this.savePending = (this.savePending || 0) + 1;
        this.setData({ savingSettings: true });
        let result;
        try {
            result = await store.saveSettings(patch);
        } catch (error) {
            result = { error: { message: (error && error.message) || '保存失败' } };
        } finally {
            this.savePending = Math.max(0, (this.savePending || 1) - 1);
            this.setData({ savingSettings: this.savePending > 0 });
        }
        if (result.error) {
            this.setData(Object.assign({}, snapshot, {
                errorText: (result.error.message || '保存失败') + '，已恢复原来的设置',
            }));
            wx.showToast({ title: '保存失败，已恢复原设置', icon: 'none' });
            return false;
        }
        this.settings = result.data;
        getApp().globalData.settings = result.data;
        return true;
    },

    async onTermStartChange(event) {
        const before = this.snapshot();
        this.setData({ termStart: event.detail.value, errorText: '' });
        await this.saveSettings({ term_start: event.detail.value }, before);
    },

    async onRemindChange(event) {
        const before = this.snapshot();
        this.setData({ remindEnabled: event.detail.value, errorText: '' });
        await this.saveSettings({ remind_enabled: event.detail.value }, before);
    },

    async onLeadChange(event) {
        const index = Number(event.detail.value) || 0;
        const options = this.data.leadOptions || LEAD_OPTIONS;
        const before = this.snapshot();
        this.setData({ leadIndex: index, errorText: '' });
        await this.saveSettings({ default_lead: options[index] }, before);
    },

    // 选择同步截止日期：存本机（日历是本机系统数据），同步时按它截断重复事件。
    onCalendarEndChange(event) {
        const value = reminder.normalizeEndDate(event && event.detail && event.detail.value, new Date());
        writeCalendarEnd(value);
        this.setData({ calendarEndDate: value, calendarEndText: endLabel(value), errorText: '' });
        wx.showToast({ title: value ? '已设置同步截止日期' : '已取消截止日期', icon: 'none' });
    },

    clearCalendarEnd() {
        writeCalendarEnd('');
        this.setData({ calendarEndDate: '', calendarEndText: endLabel(''), errorText: '' });
        wx.showToast({ title: '已改为不限截止日期', icon: 'none' });
    },

    // 微信没有删除系统日历事件的接口，只能引导用户到系统日历手动删除。
    // 这里同时提供一个「关闭所有课程提醒」入口，阻止以后再写入新的日历事件。
    openDeleteCalendar() {
        this.setData({ deleteCalendarConfirm: true });
    },

    cancelDeleteCalendar() {
        this.setData({ deleteCalendarConfirm: false });
    },

    // 微信没有删除系统日历事件的 API。此按钮只关闭小程序内的提醒开关，
    // 阻止以后再写入新事件；已写入的事件必须到手机系统日历手动删除。
    // 因此绝不能提示「已完成」，要明确告诉用户还需在系统日历继续操作。
    showManualDeleteModal(content) {
        wx.showModal({
            title: '还需在手机日历删除',
            content: content,
            showCancel: false,
            confirmText: '我知道了',
        });
    },

    async turnOffAllReminders() {
        if (this.data.calendarBusy) return;
        const ids = (this.courses || []).filter(course => course && course.remind === true).map(course => course.id);
        if (ids.length === 0) {
            // 没有可关闭的开关，但已写入系统日历的事件仍需手动删除，不能提示「已完成」
            this.showManualDeleteModal(
                '当前没有开启提醒的课程，无需再关闭开关。\n\n如果你之前同步过日历，手机系统日历里的事件不会自动删除，到点仍会响铃。请按上方的步骤在手机「日历」App 里手动删除。'
            );
            return;
        }
        this.setData({ calendarBusy: true });
        let result;
        try {
            result = await store.setCoursesRemind(ids, false);
        } catch (error) {
            result = { error: { message: (error && error.message) || '关闭失败' } };
        }
        this.setData({ calendarBusy: false });
        if (result && result.error) {
            wx.showToast({ title: result.error.message || '关闭失败，请重试', icon: 'none' });
            return;
        }
        // 同步更新内存与计数，页面即时反映，不必等下一轮 load。
        // 保留删除说明面板打开，用户看完提示后可直接照着上方步骤操作。
        this.courses = (this.courses || []).map(course => Object.assign({}, course, { remind: false }));
        this.setData({ remindCourseCount: 0 });
        this.showManualDeleteModal(
            '已关闭所有课程的上课提醒开关，之后不会再向手机日历写入新事件。\n\n但已经写入手机日历的事件不会自动删除，到点仍会响铃。请按上方 iPhone / 安卓的步骤，在手机系统日历里手动删除。'
        );
    },

    onPeriodInput(event) {
        const index = Number(event.currentTarget.dataset.index);
        const field = event.currentTarget.dataset.field;
        const periods = this.data.periods.slice();
        if (!periods[index] || !field) return;
        periods[index] = Object.assign({}, periods[index]);
        periods[index][field] = event.detail.value;
        this.setData({ periods: periods, errorText: '' });
    },

    // 滑动某一列时先更新 picker 的选中列，确认时再拼成 HH:MM。
    onPeriodTimeColumnChange(event) {
        const index = Number(event.currentTarget.dataset.index);
        const field = event.currentTarget.dataset.field;
        const column = Number(event.detail.column);
        const value = Number(event.detail.value);
        const periods = this.data.periods.slice();
        if (!periods[index]) return;
        const key = field === 'end_time' ? 'endParts' : 'startParts';
        const parts = (periods[index][key] || [0, 0]).slice();
        parts[column] = value;
        periods[index] = Object.assign({}, periods[index]);
        periods[index][key] = parts;
        this.setData({ periods: periods });
    },

    // 选完时 / 分自动拼成 HH:MM，结束时间不再早于开始时间。
    onPeriodTimeChange(event) {
        const index = Number(event.currentTarget.dataset.index);
        const field = event.currentTarget.dataset.field;
        if (field !== 'start_time' && field !== 'end_time') return;
        const picked = event.detail.value || [0, 0];
        const result = applyPeriodTime(this.data.periods, index, field, picked);
        this.setData({ periods: result.periods, errorText: '' }, () => {
            if (result.changed) wx.showToast({ title: '结束时间已自动调整', icon: 'none' });
        });
    },

    async addPeriod() {
        const periods = this.data.periods.slice();
        if (periods.length >= 16) {
            wx.showToast({ title: '最多 16 个节次', icon: 'none' });
            return;
        }
        const last = periods[periods.length - 1];
        const lastEnd = last ? S.timeToMinutes(last.end_time) : -1;
        const startMinutes = lastEnd < 0 ? 480 : lastEnd + 10;
        periods.push({
            id: null,
            sort_no: periods.length + 1,
            label: '第 ' + (periods.length + 1) + ' 节',
            start_time: toTime(startMinutes),
            end_time: toTime(startMinutes + 45),
        });
        // 与「删除节次」「快捷设节数」保持一致：新增立刻写云端，
        // 避免用户以为加好了，返回页面后却丢失。
        await this.persistPeriods(periods, '已新增节次');
    },

    // 删除 / 快捷设节数都即时写云端，避免用户以为「没生效」
    async persistPeriods(next, successText) {
        const message = this.validatePeriods(next);
        if (message) {
            wx.showToast({ title: message, icon: 'none' });
            return;
        }
        this.setData({ periods: decoratePeriods(next), saving: true, errorText: '' });
        let result;
        try {
            result = await store.replacePeriods(plainPeriods(next));
        } catch (error) {
            result = { error: { message: (error && error.message) || '保存作息失败' } };
        } finally {
            this.setData({ saving: false });
        }
        if (result.error) {
            this.setData({ errorText: result.error.message || '保存作息失败' });
            return;
        }
        const saved = decoratePeriods(result.data || []);
        const countOptions = (this.data.periodCountOptions || PERIOD_COUNT_OPTIONS).slice();
        if (countOptions.indexOf(saved.length) < 0) {
            countOptions.push(saved.length);
            countOptions.sort((a, b) => a - b);
        }
        this.setData({
            periods: saved,
            periodCountOptions: countOptions,
            periodCountLabels: countOptions.map(n => n + ' 节'),
            periodCountIndex: Math.max(0, countOptions.indexOf(saved.length)),
        });
        this.refreshPeriodSuggestions(saved);
        wx.showToast({ title: successText, icon: 'success' });
    },

    async removePeriod(event) {
        const index = Number(event.currentTarget.dataset.index);
        const periods = this.data.periods.slice();
        if (periods.length <= 1) {
            wx.showToast({ title: '至少保留一个节次', icon: 'none' });
            return;
        }
        periods.splice(index, 1);
        await this.persistPeriods(
            periods.map((item, i) => Object.assign({}, item, { sort_no: i + 1 })),
            '已删除该节次',
        );
    },

    async onQuickCountChange(event) {
        const index = Number(event.detail.value) || 0;
        const options = this.data.periodCountOptions || PERIOD_COUNT_OPTIONS;
        const target = options[index];
        if (!target) return;
        const periods = this.data.periods.slice();
        if (target > periods.length) {
            while (periods.length < target) {
                const last = periods[periods.length - 1];
                const lastEnd = last ? S.timeToMinutes(last.end_time) : -1;
                const startMinutes = lastEnd < 0 ? 480 : lastEnd + 10;
                periods.push({
                    id: null,
                    sort_no: periods.length + 1,
                    label: '第 ' + (periods.length + 1) + ' 节',
                    start_time: toTime(startMinutes),
                    end_time: toTime(startMinutes + 45),
                });
            }
        } else {
            periods.splice(target);
        }
        await this.persistPeriods(
            periods.map((item, i) => Object.assign({}, item, { sort_no: i + 1 })),
            '已设为 ' + target + ' 节',
        );
    },

    validatePeriods(periods) {
        for (let i = 0; i < periods.length; i += 1) {
            const item = periods[i];
            if (!String(item.label || '').trim()) return '第 ' + (i + 1) + ' 行的节次名称不能为空';
            if (!S.isValidTime(item.start_time) || !S.isValidTime(item.end_time)) {
                return '第 ' + (i + 1) + ' 行的时间请写成 HH:MM';
            }
            if (S.timeToMinutes(item.end_time) <= S.timeToMinutes(item.start_time)) {
                return '第 ' + (i + 1) + ' 行的结束时间要晚于开始时间';
            }
        }
        return '';
    },

    async savePeriods() {
        if (this.data.saving) return;
        const message = this.validatePeriods(this.data.periods);
        if (message) {
            this.setData({ errorText: message });
            return;
        }
        this.setData({ saving: true, errorText: '' });
        let result;
        try {
            result = await store.replacePeriods(plainPeriods(this.data.periods));
        } catch (error) {
            result = { error: { message: (error && error.message) || '保存作息失败' } };
        } finally {
            this.setData({ saving: false });
        }
        if (result.error) {
            this.setData({ errorText: result.error.message || '保存作息失败' });
            return;
        }
        const saved = decoratePeriods(result.data || []);
        const countOptions = (this.data.periodCountOptions || PERIOD_COUNT_OPTIONS).slice();
        if (countOptions.indexOf(saved.length) < 0) {
            countOptions.push(saved.length);
            countOptions.sort((a, b) => a - b);
        }
        this.setData({
            periods: saved,
            periodCountOptions: countOptions,
            periodCountLabels: countOptions.map(n => n + ' 节'),
            periodCountIndex: Math.max(0, countOptions.indexOf(saved.length)),
        });
        this.refreshPeriodSuggestions(saved);
        wx.showToast({ title: '作息时间已保存', icon: 'success' });
    },

    async resetPeriods() {
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '恢复默认作息？',
                content: '会用 10 节默认时间替换当前设置，课程不会删除。',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        const list = S.DEFAULT_PERIODS.map((item, index) => Object.assign({}, item, { id: null, sort_no: index + 1 }));
        this.setData({ periods: list }, () => this.savePeriods());
    },

    async requestSubscribe() {
        const result = await reminder.requestSubscribe();
        if (result.error) {
            wx.showModal({
                title: '微信通知还需一步配置',
                content: result.error.message + '\n\n你也可以用下面的手机日历提醒功能。',
                showCancel: false,
                confirmText: '我知道了',
            });
            return;
        }
        await this.saveSettings({ subscribe_state: JSON.stringify({ accepted: result.data.accepted, at: Date.now() }) });
        this.setData({ subscribeStatus: '已授权（' + result.data.accepted.length + ' 个模板）' });
        wx.showToast({ title: result.data.allAccepted ? '订阅消息已开启' : '部分模板未授权', icon: 'none' });
    },

    async syncCalendar() {
        if (this.data.calendarBusy) return;
        // 日历 API 必须「仅在点击行为时调用」。用页面内确认态代替 wx.showModal 的
        // await 回调：确认按钮的 tap 本身就是一次用户点击，能落在同步调用栈里。
        // showModal 的 success 是异步回调，在其中调用日历 API 会被微信拒绝。
        if (!this.data.remindEnabled) {
            wx.showToast({ title: '请先打开「启用上课提醒」总开关', icon: 'none' });
            return;
        }
        if (this.data.remindCourseCount === 0) {
            wx.showToast({ title: '还没有课程开启提醒，请先批量开提醒', icon: 'none' });
            return;
        }
        // 用户曾在系统弹窗里拒绝过日历权限时，addPhoneCalendar 会静默失败，
        // 这里主动申请一次；申请仍在点击调用栈内，不会触发微信的调用限制。
        if (this.data.calendarAuthDenied) {
            const granted = await reminder.authorizeCalendar();
            if (!granted) {
                wx.showModal({
                    title: '需要日历权限',
                    content: '请在「微信 → 我 → 设置 → 隐私 → 日历」中允许访问日历，再回来同步。提醒写入手机系统日历后，体验版和正式版都会到点提醒。',
                    showCancel: false,
                    confirmText: '我知道了',
                });
                return;
            }
            this.setData({ calendarAuthDenied: false });
        }
        this.setData({ calendarConfirm: true });
    },

    cancelCalendar() {
        this.setData({ calendarConfirm: false });
    },

    async confirmCalendar() {
        if (this.data.calendarBusy) return;
        this.setData({ calendarConfirm: false, calendarBusy: true });
        // leadIndex 可能指向 load 时动态补进的非标准提前量（如 12 分钟），
        // 必须用当前展示的 leadOptions 取值，不能用固定的 LEAD_OPTIONS。
        const leadOptions = this.data.leadOptions || LEAD_OPTIONS;
        const result = await reminder.syncCalendar(
            this.courses, this.data.termStart, leadOptions[this.data.leadIndex], this.data.calendarEndDate,
        );
        this.setData({ calendarBusy: false });
        if (result.error) {
            if (result.error.code === 'NO_COURSE_REMIND' || result.error.code === 'ALL_SKIPPED_BY_END') {
                wx.showModal({
                    title: result.error.code === 'ALL_SKIPPED_BY_END' ? '截止日期太早，没有写入提醒' : '没有需要提醒的课程',
                    content: result.error.message,
                    showCancel: false,
                    confirmText: '我知道了',
                });
                return;
            }
            wx.showToast({ title: result.error.message || '同步失败', icon: 'none' });
            return;
        }
        const info = result.data;
        // 截止日期生效时明确告诉用户，避免以为同步失败
        if (info.skippedByEnd > 0) {
            wx.showModal({
                title: '部分课程已按截止日期跳过',
                content: '有 ' + info.skippedByEnd + ' 节课在 ' + info.endDate + ' 之后才上课，按你设置的同步截止日期没有写入日历。'
                    + '\n\n如果想同步这些课，请到设置里把截止日期改晚或设为不限，再重新同步。',
                showCancel: false,
                confirmText: '我知道了',
            });
            return;
        }
        // 一次最多写入 40 条日历事件，超出的部分原来是静默丢掉的，必须明确告诉用户
        if (info.truncated) {
            wx.showModal({
                title: '有课程未同步',
                content: '一次最多写入 40 条日历提醒，本次写入 ' + info.added + ' 条。'
                    + '课程较多时请删掉不需要提醒的课程，或改用微信订阅消息；'
                    + '重复点击「同步日历」会在系统日历里产生重复事件。',
                showCancel: false,
                confirmText: '我知道了',
            });
            return;
        }
        if (info.alarmAdjusted > 0) {
            wx.showModal({
                title: '部分提醒已改为上课时响铃',
                content: '有 ' + info.alarmAdjusted + ' 节课的「提前提醒」时间点已过（临近上课才同步日历时会出现），系统日历不会补发过期提醒，已自动改为上课时刻响铃。想提前 N 分钟提醒，请在上课前至少 N 分钟完成同步。',
                showCancel: false,
                confirmText: '我知道了',
            });
            return;
        }
        const suffix = info.endDate ? '（截止 ' + info.endDate + '）' : '';
        const message = info.failed > 0
            ? '已写入 ' + info.added + ' 条，' + info.failed + ' 条未获授权' + suffix
            : '已写入 ' + info.added + ' 条日历提醒' + suffix;
        wx.showToast({ title: message, icon: 'none' });
    },

    onRetry() {
        this.restore();
    },

    noop() {},

    onUnload() {
        if (this.scrollTimer) { clearTimeout(this.scrollTimer); this.scrollTimer = null; }
    },

    goBack() {
        wx.navigateBack();
    },

    // 右上角「转发 / 分享到朋友圈」：页面级回调，缺失时菜单会灰掉并显示
    // 「当前页面不可转发/不可分享」。统一分享到首页，避免在详情页泄露课程内容。
    onShareAppMessage() {
        return {
            title: '小辰课程表 · 打开就能看到今天上什么课',
            path: '/pages/index/index',
        };
    },

    onShareTimeline() {
        return {
            title: '小辰课程表 · 按星期节次排课，支持单双周与上课提醒',
            query: '',
        };
    },
});

function toTime(minutes) {
    const total = ((minutes % 1440) + 1440) % 1440;
    const h = Math.floor(total / 60);
    const m = total % 60;
    return (h < 10 ? '0' + h : String(h)) + ':' + (m < 10 ? '0' + m : String(m));
}
