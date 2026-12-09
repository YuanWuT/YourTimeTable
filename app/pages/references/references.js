// 参考课表：好友分享后用「存为参考」保存的副本，只在本机查看，不并入自己的课表。
const store = require('../../utils/store');
const S = require('../../utils/schedule');

Page({
    data: {
        loading: true,
        list: [],
        // 查看详情
        detail: null,
        courses: [],
        weekColumns: [],
        timeRail: [],
        viewMode: 'week',
        renaming: false,
        renameText: '',
    },

    onLoad(options) {
        // 从「保存成功」弹层跳进来时带上新保存的 id，加载后直接打开这份详情
        const id = options && options.id ? String(options.id) : '';
        this.openId = id;
    },

    onShow() {
        this.load();
    },

    async load() {
        this.setData({ loading: true });
        const result = await Promise.resolve(store.listReferences());
        const list = (result && !result.error && result.data) || [];
        this.setData({ loading: false, list: list });
        // 只在首次带 id 进入时自动打开，返回列表页后不再重复弹出
        if (this.openId) {
            const id = this.openId;
            this.openId = '';
            if (list.some(item => item && String(item.id) === id)) {
                await this.openDetail({ currentTarget: { dataset: { id: id } } });
            }
        }
    },

    async openDetail(event) {
        const id = event.currentTarget.dataset.id;
        const result = await Promise.resolve(store.getReference(id));
        if (result.error) {
            wx.showToast({ title: result.error.message || '打开失败', icon: 'none' });
            return;
        }
        const ref = result.data;
        const periodsResult = await Promise.resolve(store.listPeriodsRaw());
        const rail = periodsResult && !periodsResult.error ? (periodsResult.data || []) : [];
        // 再次用本地节次重映射，确保换过作息后显示依旧正确
        const mapped = S.remapCoursesToPeriods(ref.courses || [], rail);
        const styled = S.styledCourses(mapped);
        const monday = S.mondayOf(new Date());
        const todayKey = S.formatDate(new Date());
        const grid = S.buildWeekColumns(styled, rail, monday, 'all', todayKey);
        this.detailId = ref.id;
        this.setData({
            detail: ref,
            courses: styled,
            weekColumns: grid.columns || [],
            timeRail: grid.slots || [],
            viewMode: 'week',
            renaming: false,
            // 不把原备注塞进输入框：用户直接输入即可覆盖，不用逐字删旧文字
            renameText: '',
        });
        wx.setNavigationBarTitle({ title: ref.name || '参考课表' });
    },

    closeDetail() {
        this.detailId = '';
        this.setData({ detail: null, courses: [], weekColumns: [], timeRail: [], renaming: false });
        wx.setNavigationBarTitle({ title: '我的参考课表' });
    },

    switchView(event) {
        const mode = event.currentTarget.dataset.mode;
        if (mode === 'week' || mode === 'list') this.setData({ viewMode: mode });
    },

    startRename() {
        if (!this.data.detail) return;
        this.setData({ renaming: true, renameText: '' });
    },

    cancelRename() {
        this.setData({ renaming: false });
    },

    async saveRename() {
        const name = (this.data.renameText || '').trim().slice(0, 40);
        if (!name) {
            wx.showToast({ title: '名称不能为空', icon: 'none' });
            return;
        }
        const result = await Promise.resolve(store.renameReference(this.detailId, name));
        if (result.error) {
            wx.showToast({ title: result.error.message || '保存失败', icon: 'none' });
            return;
        }
        const detail = Object.assign({}, this.data.detail, { name: name });
        const list = this.data.list.map(item => String(item.id) === String(this.detailId) ? Object.assign({}, item, { name: name }) : item);
        this.setData({ detail: detail, list: list, renaming: false });
        wx.setNavigationBarTitle({ title: name });
        wx.showToast({ title: '已更新备注', icon: 'success' });
    },

    onRenameInput(event) {
        this.setData({ renameText: (event.detail && event.detail.value) || '' });
    },

    removeDetail() {
        if (!this.detailId) return;
        wx.showModal({
            title: '删除这份参考课表？',
            content: '只会删除本机保存的这份参考副本，不会影响你自己的课表，也无法恢复。',
            confirmText: '删除',
            confirmColor: '#d95050',
            success: (res) => {
                if (!res.confirm) return;
                const result = store.removeReference(this.detailId);
                if (result.error) {
                    wx.showToast({ title: result.error.message || '删除失败', icon: 'none' });
                    return;
                }
                this.closeDetail();
                this.load();
                wx.showToast({ title: '已删除', icon: 'success' });
            },
        });
    },

    removeItem(event) {
        const id = event.currentTarget.dataset.id;
        const name = event.currentTarget.dataset.name || '这份参考课表';
        wx.showModal({
            title: '删除「' + name + '」？',
            content: '只删除本机保存的参考副本，不影响你自己的课表。',
            confirmText: '删除',
            confirmColor: '#d95050',
            success: (res) => {
                if (!res.confirm) return;
                const result = store.removeReference(id);
                if (result.error) {
                    wx.showToast({ title: result.error.message || '删除失败', icon: 'none' });
                    return;
                }
                this.load();
                wx.showToast({ title: '已删除', icon: 'success' });
            },
        });
    },

    goHome() {
        wx.switchTab({ url: '/pages/index/index' });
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
