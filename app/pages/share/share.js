// 好友分享落地页：读取云端课程快照，展示预览，确认后导入到当前用户自己的课表。
// 分享内容只含课程模板字段，不含原作者的归属 / 删除标记 / 提醒偏好。
const Session = require('../../utils/session');
const store = require('../../utils/store');
const scopes = require('../../utils/scopes');
const S = require('../../utils/schedule');

Page({
    data: {
        authState: 'checking',
        loading: true,
        importing: false,
        errorText: '',
        token: '',
        title: '',
        ownerName: '',
        courses: [],
        viewMode: 'list', // list | week
        weekColumns: [],
        timeRail: [],
    },

    onLoad(options) {
        this.token = options && options.token ? String(options.token) : '';
        wx.setNavigationBarTitle({ title: '好友分享的课程' });
    },

    onShow() {
        if (this._restoring) return;
        this._restoring = true;
        this.restore().finally(() => { this._restoring = false; });
    },

    async restore() {
        this.setData({ authState: 'checking', loading: true, errorText: '' });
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
        if (!this.token) {
            this.setData({ loading: false, errorText: '分享链接无效，请让好友重新分享' });
            return;
        }
        const result = await store.getCourseShare(this.token);
        if (result.error) {
            this.setData({ loading: false, errorText: result.error.message || '分享加载失败' });
            return;
        }
        const styled = S.styledCourses(result.data.courses || []);
        const periods = await store.listPeriodsRaw();
        const rail = periods.error ? [] : (periods.data || []);
        this.setData({
            loading: false,
            errorText: '',
            title: result.data.title,
            ownerName: result.data.ownerName,
            courses: styled,
            weekColumns: this.buildColumns(styled, rail),
            timeRail: rail,
        });
    },

    // 用当前作息节次把分享课程排成一周预览；单次 / 日期范围课程按其生效日期落在对应周。
    buildColumns(courses, periods) {
        const monday = S.mondayOf(new Date());
        const todayKey = S.formatDate(new Date());
        const columns = S.buildWeekColumns(courses, periods, monday, 'all', todayKey);
        return columns.columns || [];
    },

    switchView(event) {
        const mode = event.currentTarget.dataset.mode;
        if (mode === 'week' || mode === 'list') this.setData({ viewMode: mode });
    },

    async importCourses() {
        if (this.data.importing) return;
        const source = this.data.courses || [];
        if (source.length === 0) {
            wx.showToast({ title: '没有可导入的课程', icon: 'none' });
            return;
        }
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '导入 ' + source.length + ' 节课？',
                content: '会按你当前的身份和归属写入课表，可导入后自行修改。重复的课程会自动跳过。',
                confirmText: '导入',
                cancelText: '取消',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ importing: true });
        let result;
        try {
            const settingsResult = await store.syncSettings();
            if (settingsResult.error) throw settingsResult.error;
            const settings = settingsResult.data;
            const scope = scopes.scopeOf(settings);
            const scopeKey = scope.needsScope ? scopes.defaultWriteKey(scope) : '';
            const payload = source.map(course => ({
                title: course.title,
                teacher: course.teacher || '',
                location: course.location || '',
                day_of_week: course.day_of_week,
                period_no: course.period_no || 0,
                start_time: course.start_time,
                end_time: course.end_time,
                week_type: course.week_type || 'all',
                color: course.color || 'blue',
                note: course.note || '',
                course_mode: course.course_mode || 'term',
                effect_start: course.effect_start || '',
                effect_end: course.effect_end || '',
                scope_key: scopeKey,
            }));
            result = await store.createCoursesBatch(payload);
        } catch (error) {
            result = { error: { message: (error && error.message) || '导入失败，请重试' } };
        }
        this.setData({ importing: false });
        if (result.error) {
            wx.showToast({ title: result.error.message || '导入失败', icon: 'none' });
            return;
        }
        const added = (result.data || []).length;
        wx.showModal({
            title: added > 0 ? '导入成功' : '没有新增课程',
            content: added > 0
                ? '已导入 ' + added + ' 节课' + (added < source.length ? '，其余与现有课程重复已跳过' : '') + '。'
                : '这些课程与你现有课表重复，未做任何改动。',
            showCancel: false,
            confirmText: '知道了',
            success: () => wx.switchTab({ url: '/pages/index/index' }),
        });
    },

    goHome() {
        wx.switchTab({ url: '/pages/index/index' });
    },

    onSignedIn() {
        this.restore();
    },

    onRetry() {
        this.restore();
    },

    noop() {},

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
