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
        // 存为参考时的备注输入：用页面内弹层 + placeholder，
        // 不再用 wx.showModal 的 editable（content 是固定文本，用户得逐字删）
        showNameSheet: false,
        nameDraft: '',
        nameDefault: '',
        savingRef: false,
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
        const periods = await store.listPeriodsRaw();
        const rail = periods.error ? [] : (periods.data || []);
        // 关键：把分享者的时间按本地节次重映射，预览与导入都显示本地作息。
        // 否则分享者自定义的「第 4 节 12:46-13:25」会照搬过来，与本地节次错位、卡片被截断。
        const mapped = S.remapCoursesToPeriods(result.data.courses || [], rail);
        const styled = S.styledCourses(mapped);
        this.localCourses = mapped;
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

    // 两种导入方式：merge=并入我的课表（会与现有课程合并）；reference=只保存一份查看副本。
    chooseImport(event) {
        const mode = event.currentTarget.dataset.mode;
        if (mode === 'reference') {
            this.openNameSheet();
            return;
        }
        this.importToMyCourses();
    },

    openNameSheet() {
        if ((this.localCourses || []).length === 0) {
            wx.showToast({ title: '没有可保存的课程', icon: 'none' });
            return;
        }
        const owner = (this.data.ownerName || '').trim();
        const title = (this.data.title || '').trim();
        const base = owner ? owner + '的课程表' : (title || '好友的课程表');
        // 默认名带上节数与日期，解决列表里多份都叫「XX的课程表」分不清的问题。
        const count = (this.localCourses || []).length;
        const now = new Date();
        const stamp = String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
        const suffix = ' · ' + count + '节 · ' + stamp;
        // 预留序号空间，保证加 (2)/(3) 后仍不超 40 字
        const baseText = base.slice(0, Math.max(1, 40 - suffix.length - 5));
        let fallback = baseText + suffix;
        // 同一天存多份同名时加序号，避免列表里出现完全一样的名字
        const existing = store.listReferences();
        const names = (existing && !existing.error && existing.data)
            ? existing.data.map(item => item && item.name) : [];
        let n = 2;
        while (names.indexOf(fallback) >= 0) {
            fallback = baseText + suffix + '(' + n + ')';
            n += 1;
        }
        this.setData({
            showNameSheet: true,
            nameDraft: '',
            nameDefault: fallback.slice(0, 40),
            savingRef: false,
        });
    },

    closeNameSheet() {
        this.setData({ showNameSheet: false, nameDraft: '', savingRef: false });
    },

    onNameInput(event) {
        this.setData({ nameDraft: (event.detail && event.detail.value) || '' });
    },

    async importToMyCourses() {
        if (this.data.importing) return;
        const source = this.localCourses || [];
        if (source.length === 0) {
            wx.showToast({ title: '没有可导入的课程', icon: 'none' });
            return;
        }
        // 先读到归属，才能在确认弹窗里点明「写进哪个孩子 / 班级」。
        // 老师处于「全部班级」查看态时 defaultWriteKey 会落到第一个班，
        // 不点明的话用户会以为写进全部班级，属于静默误写。
        let settings;
        let scope;
        let scopeKey = '';
        try {
            const settingsResult = await store.syncSettings();
            if (settingsResult.error) throw settingsResult.error;
            settings = settingsResult.data;
            scope = scopes.scopeOf(settings);
            scopeKey = scope.needsScope ? scopes.defaultWriteKey(scope) : '';
        } catch (error) {
            wx.showToast({ title: (error && error.message) || '读取设置失败，请重试', icon: 'none' });
            return;
        }
        // 目标是哪个归属：学生 / 单一归属直接说名字；全部班级态点明落在第一个班。
        let targetText = '你自己的课表';
        if (scope && scope.needsScope) {
            const target = (scope.list || []).find(item => String(item.id) === String(scopeKey));
            targetText = scope.isAll
                ? '第一个班级「' + ((target && target.name) || '') + '」（当前是全部班级查看态，导入只能落到一个班）'
                : '「' + ((target && target.name) || scope.label || '') + '」';
        }
        // 单次 / 日期范围课带着分享者的具体日期，过期后就不再显示，必须提前告知。
        const dated = source.filter(course => course.course_mode === 'once' || course.course_mode === 'range');
        const datedHint = dated.length > 0
            ? '\n其中 ' + dated.length + ' 节带指定日期（单次 / 日期范围），日期沿用分享者的，过期后不再显示，导入后可自行修改。'
            : '';
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '并入我的课表？',
                content: '会把 ' + source.length + ' 节课并入 ' + targetText
                    + '，与你已有的课程合并（时间相同的重复课程会跳过，不会删掉你原有的课）。' + datedHint,
                confirmText: '确认并入',
                cancelText: '取消',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ importing: true });
        let result;
        try {
            // 用重映射后的课程写入：时间按本地节次，与课表格子一致。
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
                ? '已并入 ' + added + ' 节课' + (added < source.length ? '，其余与现有课程重复已跳过' : '') + '。'
                : '这些课程与你现有课表重复，未做任何改动。',
            showCancel: false,
            confirmText: '知道了',
            success: () => wx.switchTab({ url: '/pages/index/index' }),
        });
    },

    // 保存为「查看用」参考课表：只存本机，可加备注，完全不碰自己的课表。
    async saveAsReference() {
        if (!this.data.showNameSheet || this.data.savingRef) return;
        const source = this.localCourses || [];
        if (source.length === 0) {
            wx.showToast({ title: '没有可保存的课程', icon: 'none' });
            return;
        }
        // 备注可留空：placeholder 里的默认名只是提示，不写进输入框，
        // 用户不必删任何文字；留空时用默认名保存。
        const name = (this.data.nameDraft || '').trim().slice(0, 40) || this.data.nameDefault || '好友的课程表';
        this.setData({ savingRef: true });
        const result = await Promise.resolve(store.saveReference({
            name: name,
            ownerName: this.data.ownerName || '',
            courses: source,
        }));
        this.setData({ savingRef: false, showNameSheet: false, nameDraft: '' });
        if (result.error) {
            wx.showToast({ title: result.error.message || '保存失败', icon: 'none' });
            return;
        }
        const savedId = result.data && result.data.id ? String(result.data.id) : '';
        wx.showModal({
            title: '已保存到参考课表',
            content: '「' + name + '」只保存在本机，不会影响你自己的课表。点击「知道了」打开这份参考课表。',
            showCancel: false,
            confirmText: '知道了',
            success: () => this.openReferences(savedId),
        });
    },

    // 从分享页进入参考课表时，必须把分享落地页从页面栈里替换掉。
    // 否则：参考详情 → 返回 → 参考列表 → 左上角 → 又回到分享页 → 再返回才到课表，
    // 用户要多点两次。用 redirectTo 后栈里只剩 tab 首页 + 参考页，
    // 参考页左上角返回即可直达自己的课表。
    // 若栈里没有首页 tab（用户直接从分享卡片冷启动进入），先切回首页重建栈，
    // 再压入参考页，保证返回始终有落点。
    openReferences(savedId) {
        const url = '/pages/references/references' + (savedId ? '?id=' + encodeURIComponent(savedId) : '');
        const pages = getCurrentPages ? getCurrentPages() : [];
        const homeIndex = (pages || []).findIndex(item => item && item.route === 'pages/index/index');
        if (homeIndex >= 0 && homeIndex === pages.length - 2) {
            // 首页恰好在分享页下面：直接替换分享页，无 tab 切换闪烁。
            wx.redirectTo({ url: url });
            return;
        }
        // 分享卡片冷启动进来时栈里没有首页（或首页不在紧邻位置）：
        // 先切回首页重建栈，再压入参考页，保证参考页左上角返回直达课表。
        wx.switchTab({
            url: '/pages/index/index',
            success: () => wx.navigateTo({ url: url }),
            fail: () => wx.reLaunch({ url: '/pages/index/index' }),
        });
    },

    goReferences() {
        this.openReferences('');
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
        // 已在分享落地页的好友再转发时，带当前 token 把同一份课程快照传下去，
        // 否则第三人只会打开首页、看不到这份课程，分享链在此断掉。
        if (this.token) {
            return {
                title: (this.data.ownerName ? this.data.ownerName + '的课程表' : '好友分享的课程表') + ' · 点开可导入',
                path: '/pages/share/share?token=' + this.token,
            };
        }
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
