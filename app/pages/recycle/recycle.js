const Session = require('../../utils/session');
const store = require('../../utils/store');
const scopes = require('../../utils/scopes');
const S = require('../../utils/schedule');

Page({
    data: {
        authState: 'checking',
        loading: true,
        errorText: '',
        items: [],
        busy: false,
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
        const result = await store.listDeletedCourses(settingsResult.data.role);
        if (result.error) {
            this.setData({ loading: false, errorText: result.error.message || '加载失败' });
            return;
        }
        this.setData({
            loading: false,
            errorText: '',
            items: S.styledCourses(scopes.decorate(result.data || [], settingsResult.data)),
        });
    },

    async restoreOne(event) {
        if (this.data.busy) return;
        const id = event.currentTarget.dataset.id;
        const target = (this.data.items || []).find(item => String(item.id) === String(id));
        this.setData({ busy: true });
        // 课程被删后可能又重新导入了同一节；直接恢复会留下两条一模一样的课。
        // 网格显示层会去重，用户看不到，但云端会越积越多。
        if (target) {
            const settingsResult = await store.syncSettings();
            const role = settingsResult.error ? null : settingsResult.data.role;
            const existingResult = role ? await store.listCourses(role) : { data: [], error: null };
            const duplicate = (existingResult.data || []).some(course => S.isSameCourseSlot(course, target));
            if (duplicate) {
                this.setData({ busy: false });
                const force = await new Promise((resolve) => {
                    wx.showModal({
                        title: '课表里已有同一节课',
                        content: '「' + target.title + '」在当前身份的课表里已经存在，继续恢复会出现重复。确定仍要恢复吗？',
                        confirmText: '仍然恢复',
                        cancelText: '先不恢复',
                        success: res => resolve(Boolean(res.confirm)),
                        fail: () => resolve(false),
                    });
                });
                if (!force) return;
                this.setData({ busy: true });
            }
        }
        let result;
        try {
            result = await store.restoreCourse(id);
        } catch (error) {
            result = { error: { message: (error && error.message) || '恢复失败' } };
        } finally {
            this.setData({ busy: false });
        }
        if (result.error) {
            wx.showToast({ title: result.error.message || '恢复失败', icon: 'none' });
            return;
        }
        wx.showToast({ title: '已恢复到课表', icon: 'success' });
        await this.load();
    },

    async purgeOne(event) {
        if (this.data.busy) return;
        const id = event.currentTarget.dataset.id;
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '彻底删除？',
                content: '彻底删除后无法再恢复，需要重新录入。',
                confirmText: '彻底删除',
                confirmColor: '#d95050',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ busy: true });
        let result;
        try {
            result = await store.purgeCourse(id);
        } catch (error) {
            result = { error: { message: (error && error.message) || '删除失败' } };
        } finally {
            this.setData({ busy: false });
        }
        if (result.error) {
            wx.showToast({ title: result.error.message || '删除失败', icon: 'none' });
            return;
        }
        wx.showToast({ title: '已彻底删除', icon: 'success' });
        await this.load();
    },

    goSchedule() {
        wx.switchTab({ url: '/pages/index/index' });
    },

    goBack() {
        wx.navigateBack();
    },

    onRetry() {
        this.restore();
    },

    onDemo() {
        wx.switchTab({ url: '/pages/index/index' });
    },

    noop() {},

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
