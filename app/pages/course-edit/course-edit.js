const { COURSE_COLORS, NOTE_MAX_LENGTH } = require('../../utils/config');
const Session = require('../../utils/session');
const store = require('../../utils/store');
const scopes = require('../../utils/scopes');
const S = require('../../utils/schedule');

const LEAD_OPTIONS = [0, 5, 10, 15, 20, 30, 45, 60];
// 编辑态只回填业务字段：id / deleted / deleted_at / role / created_at 是云端元数据，
// 整包回写会把软删除标记等一起写回去。
const FORM_FIELDS = [
    'title', 'teacher', 'location', 'day_of_week', 'period_no',
    'start_time', 'end_time', 'week_type', 'color', 'note', 'remind', 'lead_minutes',
    'course_mode', 'effect_start', 'effect_end',
    'scope_key',
];
const WEEK_TYPES = [
    { key: 'all', name: '每周' },
    { key: 'odd', name: '仅单周' },
    { key: 'even', name: '仅双周' },
];

// 单次 / 日期范围课程按真实日期生效，「重复周次」不适用：
// UI 上不高亮任何周次选项，也不允许点击，避免和「仅单次」自相矛盾。
function weekTypeSelection(mode, weekType) {
    const dated = mode === 'once' || mode === 'range';
    return WEEK_TYPES.map(item => Object.assign({}, item, {
        selected: !dated && item.key === weekType,
    }));
}
// 生效范围：整学期（默认，兼容老数据）、仅单次、日期范围
const COURSE_MODES = [
    { key: 'term', name: '整个学期' },
    { key: 'once', name: '仅单次' },
    { key: 'range', name: '日期范围' },
];

// 时间按「小时 / 分钟」两列选择，不再要求用户手工输入冒号。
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

// 结束时间必须晚于开始时间。用户改开始时间导致原结束时间失效时，
// 自动补一节课的默认时长，避免出现 09:00–08:45 这种先于开始的无效区间。
function withValidEnd(form) {
    const start = S.timeToMinutes(form.start_time);
    const end = S.timeToMinutes(form.end_time);
    if (start < 0 || (end >= 0 && end > start)) return { form: form, changed: false };
    const next = Math.min(23 * 60 + 59, start + 45);
    const adjusted = S.pad2(Math.floor(next / 60)) + ':' + S.pad2(next % 60);
    if (adjusted === form.end_time) return { form: form, changed: false };
    return { form: Object.assign({}, form, { end_time: adjusted }), changed: true };
}

// 表单时间变化后同步 picker 的选中位置与展示文本（WXML 里不做复杂运算）。
function timeState(form) {
    const start = timeParts(form.start_time);
    const end = timeParts(form.end_time);
    return {
        startParts: start,
        endParts: end,
        startHour: HOURS[start[0]],
        startMinute: MINUTES[start[1]],
        endHour: HOURS[end[0]],
        endMinute: MINUTES[end[1]],
        noteLength: String(form.note || '').length,
    };
}

function emptyForm() {
    const day = S.dayOfWeek(new Date());
    return {
        title: '',
        teacher: '',
        location: '',
        day_of_week: day,
        period_no: 0,
        start_time: '08:00',
        end_time: '08:45',
        week_type: 'all',
        color: 'blue',
        note: '',
        // 用户要求：提醒默认关闭，需用户主动开启
        remind: false,
        lead_minutes: 15,
        course_mode: 'term',
        effect_start: '',
        effect_end: '',
        scope_key: '',
    };
}

Page({
    data: {
        authState: 'checking',
        loading: true,
        saving: false,
        errorText: '',
        isEdit: false,
        courseId: null,
        form: emptyForm(),
        dayNames: S.DAY_NAMES,
        dayIndex: 0,
        periods: [],
        periodNames: [],
        periodIndex: 0,
        weekTypes: WEEK_TYPES,
        courseModes: COURSE_MODES,
        modeIndex: 0,
        colors: COURSE_COLORS,
        leadOptions: LEAD_OPTIONS.slice(),
        leadLabels: LEAD_OPTIONS.map(value => value === 0 ? '上课时提醒' : '提前 ' + value + ' 分钟'),
        leadIndex: 3,
        deletedCount: 0,
        scopePickerVisible: false,
        scopeEmpty: false,
        scopeFieldLabel: '',
        scopeNames: [],
        scopeIndex: 0,
        scopeKey: '',
        noteMax: NOTE_MAX_LENGTH,
        noteLength: 0,
        hours: HOURS,
        minutes: MINUTES,
        timeRange: TIME_RANGE,
        startParts: [8, 0],
        endParts: [8, 45],
        startHour: '08',
        startMinute: '00',
        endHour: '08',
        endMinute: '45',
    },

    onLoad(options) {
        this.courseId = options && options.id ? options.id : null;
        // 网格录入页点空格子时会带上 day / period，用来预填星期与上课时间
        this.presetDay = options && options.day ? Number(options.day) : 0;
        this.presetPeriod = options && options.period ? Number(options.period) : 0;
        wx.setNavigationBarTitle({ title: this.courseId ? '编辑课程' : '添加课程' });
        this.setData({ isEdit: Boolean(this.courseId) });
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
        const role = settingsResult.data.role;
        const scope = scopes.scopeOf(settingsResult.data);
        this.settings = settingsResult.data;
        this.scope = scope;
        const [periodsResult, deletedResult] = await Promise.all([
            store.listPeriods(),
            store.listDeletedCourses(role),
        ]);
        if (periodsResult.error) {
            this.setData({ loading: false, errorText: periodsResult.error.message || '加载作息失败' });
            return;
        }
        const periods = periodsResult.data || [];
        // 第 0 项是「自定义时间」，手动改过时间后就停在这一项
        const periodNames = ['自定义时间'].concat(
            periods.map(item => item.label + '  ' + item.start_time + '–' + item.end_time),
        );
        let form = emptyForm();
        if (this.courseId) {
            // 「全部班级」范围里查找：即使当前正看某一个班级，也能编辑另一个班的课
            const coursesResult = await store.listCourses(role, {
                scope: Object.assign({}, scope, { isAll: true }),
            });
            if (coursesResult.error) {
                this.setData({ loading: false, errorText: coursesResult.error.message || '加载课程失败' });
                return;
            }
            const found = (coursesResult.data || []).find(item => String(item.id) === String(this.courseId));
            if (!found) {
                this.setData({ loading: false, errorText: '这条课程不存在或已被删除' });
                return;
            }
            form = Object.assign(emptyForm(), FORM_FIELDS.reduce((acc, key) => {
                if (found[key] !== undefined) acc[key] = found[key];
                return acc;
            }, {}));
        } else {
            if (this.presetDay >= 1 && this.presetDay <= 7) form.day_of_week = this.presetDay;
            if (this.presetPeriod > 0) {
                const slot = periods.find(item => Number(item.sort_no) === this.presetPeriod);
                if (slot) {
                    form.period_no = slot.sort_no;
                    form.start_time = slot.start_time;
                    form.end_time = slot.end_time;
                }
            }
        }
        // 归属：家长选孩子、老师选班级；学生身份不显示也不写入。
        // 老课程没有 scope_key，按兼容规则落在第一个孩子 / 班级名下，保存时完成认领。
        const scopeList = scope.list || [];
        const scopeNames = scopeList.map(item => {
            const summary = scopes.summaryOf(item);
            return summary ? item.name + ' · ' + summary : item.name;
        });
        let scopeKey = String(form.scope_key || '');
        if (!scope.needsScope) {
            scopeKey = '';
        } else {
            if (!this.courseId) scopeKey = scopes.defaultWriteKey(scope);
            else if (!scopeKey) scopeKey = scopes.legacyKey(scope);
            if (scopeList.length === 0) scopeKey = '';
        }
        let scopeIndex = scopeList.findIndex(item => item.id === scopeKey);
        if (scopeIndex < 0) scopeIndex = 0;
        if (scopeList.length > 0) scopeKey = scopeList[scopeIndex].id;
        form.scope_key = scopeKey;

        const leadValue = Number(form.lead_minutes);
        const leadOptions = LEAD_OPTIONS.slice();
        if (leadOptions.indexOf(leadValue) < 0) {
            leadOptions.push(leadValue);
            leadOptions.sort((a, b) => a - b);
        }
        const leadIndex = Math.max(0, leadOptions.indexOf(leadValue));
        // 历史数据里可能有更长的备注，编辑时也统一收到上限，避免课表格子被撑乱。
        form.note = String(form.note || '').slice(0, NOTE_MAX_LENGTH);
        const colors = COURSE_COLORS.map(item => Object.assign({}, item, { selected: item.key === form.color }));
        const weekTypes = weekTypeSelection(form.course_mode, form.week_type);
        const modeIndex = Math.max(0, COURSE_MODES.findIndex(item => item.key === form.course_mode));
        const foundIndex = periods.findIndex(item => Number(item.sort_no) === Number(form.period_no));
        this.setData(Object.assign({
            loading: false,
            errorText: '',
            form: form,
            dayIndex: Number(form.day_of_week) - 1,
            periods: periods,
            periodNames: periodNames,
            periodIndex: Number(form.period_no) > 0 && foundIndex >= 0 ? foundIndex + 1 : 0,
            colors: colors,
            weekTypes: weekTypes,
            modeIndex: modeIndex,
            leadOptions: leadOptions,
            leadLabels: leadOptions.map(value => value === 0 ? '上课时提醒' : '提前 ' + value + ' 分钟'),
            leadIndex: leadIndex,
            deletedCount: (deletedResult.data || []).length,
            scopePickerVisible: scope.needsScope && scopeList.length > 0,
            scopeEmpty: scope.needsScope && scopeList.length === 0,
            scopeFieldLabel: scope.kind ? scope.kind.noun : '',
            scopeNames: scopeNames,
            scopeIndex: scopeIndex,
            scopeKey: scopeKey,
        }, timeState(form)));
    },

    onFieldInput(event) {
        const field = event.currentTarget.dataset.field;
        if (!field) return;
        const rawValue = event.detail.value;
        const value = field === 'note' ? String(rawValue || '').slice(0, NOTE_MAX_LENGTH) : rawValue;
        const form = Object.assign({}, this.data.form);
        form[field] = value;
        const patch = { form: form, errorText: '' };
        if (field === 'note') patch.noteLength = String(value).length;
        // 时间已改用 picker，输入框不再接收 start_time / end_time，删掉失效的节次重置分支
        this.setData(patch);
    },

    // 滚动小时 / 分钟列时同步 picker 的选中位置，两列互相独立。
    onTimeColumnChange(event) {
        const which = event.currentTarget.dataset.which;
        const column = Number(event.detail.column);
        const value = Number(event.detail.value);
        const key = which === 'end' ? 'endParts' : 'startParts';
        const parts = (this.data[key] || [0, 0]).slice();
        parts[column] = value;
        const patch = {};
        patch[key] = parts;
        this.setData(patch);
    },

    // 选完时 / 分自动拼成 HH:MM；改开始时间时结束时间自动联动到更晚，
    // 保证不会出现 09:00–08:45 这种先于开始的无效区间。
    onTimeChange(event) {
        const field = event.currentTarget.dataset.field;
        if (field !== 'start_time' && field !== 'end_time') return;
        const picked = event.detail.value || [0, 0];
        const hour = Math.min(23, Math.max(0, Number(picked[0]) || 0));
        const minute = Math.min(59, Math.max(0, Number(picked[1]) || 0));
        let form = Object.assign({}, this.data.form, { period_no: 0 });
        form[field] = S.pad2(hour) + ':' + S.pad2(minute);
        const checked = withValidEnd(form);
        form = checked.form;
        const patch = Object.assign({
            form: form,
            periodIndex: 0,
            errorText: '',
        }, timeState(form));
        this.setData(patch, () => {
            if (checked.changed) wx.showToast({ title: '结束时间已自动调整', icon: 'none' });
        });
    },

    onDayChange(event) {
        const index = Number(event.detail.value) || 0;
        const form = Object.assign({}, this.data.form, { day_of_week: index + 1 });
        this.setData({ dayIndex: index, form: form });
    },

    onPeriodChange(event) {
        const index = Number(event.detail.value) || 0;
        if (index === 0) {
            const form = Object.assign({}, this.data.form, { period_no: 0 });
            this.setData(Object.assign({ periodIndex: 0, form: form, errorText: '' }, timeState(form)));
            return;
        }
        const period = this.data.periods[index - 1];
        if (!period) return;
        const form = Object.assign({}, this.data.form, {
            period_no: period.sort_no,
            start_time: period.start_time,
            end_time: period.end_time,
        });
        this.setData(Object.assign({ periodIndex: index, form: form, errorText: '' }, timeState(form)));
    },

    onWeekType(event) {
        // 单次 / 日期范围课程按日期生效，周次不参与，点击应直接忽略
        const mode = this.data.form.course_mode;
        if (mode === 'once' || mode === 'range') return;
        const key = event.currentTarget.dataset.key;
        const weekTypes = this.data.weekTypes.map(item => Object.assign({}, item, { selected: item.key === key }));
        this.setData({ weekTypes: weekTypes, form: Object.assign({}, this.data.form, { week_type: key }) });
    },

    onColor(event) {
        const key = event.currentTarget.dataset.key;
        const colors = this.data.colors.map(item => Object.assign({}, item, { selected: item.key === key }));
        this.setData({ colors: colors, form: Object.assign({}, this.data.form, { color: key }) });
    },

    onScopeChange(event) {
        const index = Number(event.detail.value) || 0;
        const list = (this.scope && this.scope.list) || [];
        if (!list[index]) return;
        const key = list[index].id;
        this.setData({
            scopeIndex: index,
            scopeKey: key,
            form: Object.assign({}, this.data.form, { scope_key: key }),
            errorText: '',
        });
    },

    onModeChange(event) {
        const index = Number(event.detail.value) || 0;
        const mode = COURSE_MODES[index] || COURSE_MODES[0];
        const form = Object.assign({}, this.data.form, { course_mode: mode.key });
        // 仅单次：起止日期收敛为同一天，避免只填一个日期的歧义
        if (mode.key === 'once' && !form.effect_start) form.effect_start = S.formatDate(new Date());
        if (mode.key === 'once') form.effect_end = form.effect_start;
        if (mode.key === 'range' && !form.effect_end) form.effect_end = form.effect_start;
        // 切换生效范围时同步周次选项：单次 / 日期范围不高亮任何周次；
        // 切回整个学期时恢复用户原来选过的周次（默认每周）。
        const weekTypes = weekTypeSelection(mode.key, form.week_type);
        this.setData({ modeIndex: index, form: form, weekTypes: weekTypes, errorText: '' });
    },

    // 起始 / 结束日期选择：date 模式返回 YYYY-MM-DD；单次模式下两端联动
    onEffectDateChange(event) {
        const field = event.currentTarget.dataset.field;
        if (field !== 'effect_start' && field !== 'effect_end') return;
        const picked = S.parseDate(event.detail.value);
        const value = picked ? S.formatDate(picked) : '';
        const form = Object.assign({}, this.data.form, { [field]: value });
        if (form.course_mode === 'once') form.effect_end = value;
        this.setData({ form: form, errorText: '' });
    },

    onRemindChange(event) {
        this.setData({ form: Object.assign({}, this.data.form, { remind: event.detail.value }) });
    },

    onLeadChange(event) {
        const index = Number(event.detail.value) || 0;
        const options = this.data.leadOptions || LEAD_OPTIONS;
        this.setData({
            leadIndex: index,
            form: Object.assign({}, this.data.form, { lead_minutes: options[index] }),
        });
    },

    validate(form) {
        if (!String(form.title || '').trim()) return '请填写课程名称';
        if (!S.isValidTime(form.start_time)) return '开始时间无效，请重新按小时、分钟选择';
        if (!S.isValidTime(form.end_time)) return '结束时间无效，请重新按小时、分钟选择';
        if (S.timeToMinutes(form.end_time) <= S.timeToMinutes(form.start_time)) {
            return '结束时间要晚于开始时间（暂不支持跨午夜课程）';
        }
        if (form.course_mode === 'once' || form.course_mode === 'range') {
            if (!form.effect_start) return '请选择开始日期';
            if (form.course_mode === 'range' && !form.effect_end) return '请选择结束日期';
            if (form.effect_end && form.effect_end < form.effect_start) return '结束日期不能早于开始日期';
        }
        if (this.data.scopeEmpty) return '请先添加孩子 / 班级，再录入课程';
        if (this.data.scopePickerVisible && !this.data.scopeKey) {
            return '请选择所属' + this.data.scopeFieldLabel;
        }
        return '';
    },

    // 校验失败必须让用户看见：按钮上方红字 + toast + 回到页面顶部，避免「点了没反应」
    showError(message) {
        this.setData({ errorText: message });
        wx.showToast({ title: message, icon: 'none', duration: 2500 });
        wx.pageScrollTo({ scrollTop: 0, duration: 200 });
    },

    async save() {
        if (this.data.saving) return;
        const raw = this.data.form;
        const form = Object.assign({}, raw, {
            title: String(raw.title || '').trim(),
            note: String(raw.note || '').slice(0, NOTE_MAX_LENGTH),
            start_time: S.normalizeTime(raw.start_time) || String(raw.start_time || '').trim(),
            end_time: S.normalizeTime(raw.end_time) || String(raw.end_time || '').trim(),
        });
        const message = this.validate(form);
        if (message) {
            this.showError(message);
            return;
        }
        // 与作息节次只差几分钟的零碎时间（08:40 / 10:29）会擦到相邻节次，
        // 保存前收敛到该节次的标准时间，避免同一时段被算成两节课。
        const finalForm = S.snapCourseToPeriods(form, this.data.periods);
        const aligned = finalForm.start_time !== form.start_time || finalForm.end_time !== form.end_time;
        // 单次 / 日期范围课程的「星期」必须由生效日期推导，否则日期和星期不一致会导致
        // 课程在课表格子里永远排不进去。整学期课程保持用户手选的星期不变。
        if (finalForm.course_mode === 'once' || finalForm.course_mode === 'range') {
            const dayDate = S.parseDate(finalForm.effect_start);
            if (dayDate) finalForm.day_of_week = S.dayOfWeek(dayDate);
        }
        // 冲突比对按「表单选定的归属」进行：老师看全部班级时，
        // 也要跟目标班级里已有的课比，不能只跟当前视图里的课比。
        const targetScope = this.data.scopePickerVisible
            ? Object.assign({}, this.scope, { key: this.data.scopeKey, isAll: false })
            : null;
        const existing = targetScope
            ? await store.listCourses(undefined, { scope: targetScope })
            : await store.listCourses();
        if (existing.error) {
            this.showError(existing.error.message || '无法核对已有课程，请稍后重试');
            return;
        }
        const existingList = existing.data || [];
        const original = this.courseId
            ? existingList.find(item => String(item.id) === String(this.courseId))
            : null;
        // 只改标题 / 地点 / 备注时不检查；时间确实变了才检查「新造成的」重叠。
        // 历史数据里本来就有重叠的课程，编辑时不应被拦到保存不了。
        const timeChanged = !original
            || original.day_of_week !== finalForm.day_of_week
            || original.week_type !== finalForm.week_type
            || original.start_time !== finalForm.start_time
            || original.end_time !== finalForm.end_time;
        let conflicts = timeChanged ? S.findConflicts(finalForm, existingList, this.courseId) : [];
        if (original) {
            conflicts = conflicts.filter(course => !S.coursesConflict(original, course));
        }
        if (conflicts.length > 0) {
            this.showError('与' + S.conflictLabel(conflicts[0]) + '时间重叠，请调整上课时间或先删除原课程');
            return;
        }
        this.setData({ form: finalForm, saving: true, errorText: '' });
        // 只提交业务字段，杜绝把 id / deleted / deleted_at 等云端元数据整体回写
        const payload = FORM_FIELDS.reduce((acc, key) => {
            if (finalForm[key] !== undefined) acc[key] = finalForm[key];
            return acc;
        }, {});
        let result;
        try {
            result = this.courseId
                ? await store.updateCourse(this.courseId, payload)
                : await store.createCourse(payload);
        } catch (error) {
            result = { error: { message: (error && error.message) || '保存失败，请重试' } };
        }
        this.setData({ saving: false });
        if (result.error) {
            this.showError(result.error.message || '保存失败，请重试');
            return;
        }
        wx.showToast({ title: aligned ? '已保存，时间已按作息对齐' : '已保存', icon: 'success' });
        // 时间不在任何节次内时，课表只能把它放到最近的格子；
        // 是否增加 / 调整节次交给用户确认，不擅自改动节次数据。
        const unmatched = S.unmatchedCourses([finalForm], this.data.periods);
        if (unmatched.length > 0) {
            const confirmed = await new Promise((resolve) => {
                wx.showModal({
                    title: '这节课的时间不在现有节次内',
                    content: finalForm.start_time + '–' + finalForm.end_time
                        + ' 不在任何作息节次范围内，课表会把它放在最接近的节次。是否现在去增加 / 调整节次？',
                    confirmText: '去设置节次',
                    cancelText: '暂不',
                    success: res => resolve(Boolean(res.confirm)),
                    fail: () => resolve(false),
                });
            });
            if (confirmed) {
                wx.navigateTo({ url: '/pages/settings/settings?focus=periods' });
                return;
            }
        }
        this.navTimer = setTimeout(() => wx.navigateBack(), 700);
    },

    async remove() {
        if (!this.courseId || this.data.saving) return;
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '删除这节课？',
                content: '删除后会进入「已删除的课程」，可以随时恢复，不用重新录入。',
                confirmText: '删除',
                confirmColor: '#d95050',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ saving: true });
        let result;
        try {
            result = await store.removeCourse(this.courseId);
        } catch (error) {
            result = { error: { message: (error && error.message) || '删除失败' } };
        } finally {
            this.setData({ saving: false });
        }
        if (result.error) {
            wx.showToast({ title: result.error.message || '删除失败', icon: 'none' });
            return;
        }
        wx.showToast({ title: '已移入已删除', icon: 'success' });
        this.navTimer = setTimeout(() => wx.navigateBack(), 700);
    },

    goRecycle() {
        wx.navigateTo({ url: '/pages/recycle/recycle' });
    },

    goPeriods() {
        wx.navigateTo({ url: '/pages/settings/settings?focus=periods' });
    },

    goScopes() {
        wx.navigateTo({ url: '/pages/scopes/scopes' });
    },

    onUnload() {
        if (this.navTimer) { clearTimeout(this.navTimer); this.navTimer = null; }
    },

    goBack() {
        wx.navigateBack();
    },

    onRetry() {
        this.restore();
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
