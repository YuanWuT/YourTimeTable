const { cloud } = require('../../utils/cloud');
const { ROLES } = require('../../utils/config');
const Session = require('../../utils/session');
const store = require('../../utils/store');
const scopes = require('../../utils/scopes');
const S = require('../../utils/schedule');

// 身份介绍按当前角色展示：家长只看孩子、老师只看班级，不交叉提到另一种角色。
function roleIntroOf(role) {
    if (role === 'parent') return '身份保存在云端；家长可添加多个孩子，每个孩子各有一份独立课表';
    if (role === 'teacher') return '身份保存在云端；老师可添加多个班级，每个班级各有一份独立课表';
    return '身份保存在云端；学生课表独立保存，换手机登录仍可查看';
}

Page({
    data: {
        authState: 'checking',
        loading: true,
        errorText: '',
        displayName: '微信用户',
        initial: '微',
        avatarUrl: '',
        role: 'student',
        roleName: '学生',
        roleIcon: '🎒',
        roleDesc: '管理我自己的课表',
        roleIntro: '身份保存在云端；学生课表独立保存，换手机登录仍可查看',
        roleOptions: [],
        showRolePicker: false,
        scopeManageVisible: false,
        scopeLabel: '',
        scopeManageLabel: '',
        scopeIconText: '',
        courseCount: 0,
        periodCount: 0,
        importCount: 0,
        referenceCount: 0,
        signOutBusy: false,
        deleteBusy: false,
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
        const user = (result.data && result.data.user) || {};
        const name = user.name || '微信用户';
        this.setData({
            authState: 'signed-in',
            displayName: name,
            initial: String(name).charAt(0) || '微',
            avatarUrl: user.avatarUrl || '',
        });
        await this.load();
    },

    async load() {
        this.setData({ loading: true, errorText: '' });
        const settingsResult = await store.syncSettings();
        if (settingsResult.error) {
            this.setData({ loading: false, errorText: settingsResult.error.message || '加载失败' });
            return;
        }
        const settings = settingsResult.data;
        const results = await Promise.all([
            store.listCourses(settings.role),
            store.listPeriods(),
            store.listImports(),
            Promise.resolve(store.listReferences()),
        ]);
        const problem = results.find(item => item && item.error);
        if (problem) {
            this.setData({ loading: false, errorText: problem.error.message || '加载失败' });
            return;
        }
        const role = ROLES.find(item => item.key === settings.role) || ROLES[0];
        const scope = scopes.scopeOf(settings);
        this.settings = settings;
        this.setData({
            loading: false,
            errorText: '',
            role: role.key,
            roleName: role.name,
            roleIcon: role.icon,
            roleDesc: role.desc,
            roleIntro: roleIntroOf(role.key),
            scopeManageVisible: scope.needsScope,
            scopeLabel: scope.empty ? '尚未添加' : scope.label,
            scopeManageLabel: scope.kind ? scope.kind.manageLabel : '',
            scopeIconText: scope.needsScope ? scope.icon : '',
            courseCount: (results[0].data || []).length,
            periodCount: (results[1].data || []).length,
            importCount: (results[2].data || []).length,
            referenceCount: results[3] && !results[3].error ? (results[3].data || []).length : 0,
        });
    },

    onSignedIn() {
        getApp().resetSession();
        this.restore();
    },

    onDemo() {
        wx.switchTab({ url: '/pages/index/index' });
    },

    openRolePicker() {
        const options = ROLES.map(item => Object.assign({}, item, { selected: item.key === this.data.role }));
        this.setData({ showRolePicker: true, roleOptions: options });
    },

    closeRolePicker() {
        this.setData({ showRolePicker: false });
    },

    async pickRole(event) {
        const key = event.currentTarget.dataset.key;
        this.setData({ showRolePicker: false });
        if (!key || key === this.data.role) return;
        const result = await store.saveSettings({ role: key });
        if (result.error) {
            wx.showToast({ title: result.error.message || '切换失败', icon: 'none' });
            return;
        }
        const role = ROLES.find(item => item.key === key) || ROLES[0];
        this.settings = result.data;
        getApp().globalData.settings = result.data;
        this.setData({ role: role.key, roleName: role.name, roleIcon: role.icon, roleDesc: role.desc });
        wx.showToast({ title: '已切换为' + role.name, icon: 'success' });
        // 重新统计新身份下的课程数量与课表
        await this.load();
    },

    // 三项统计都可以点开，跳到各自对应的内容页
    onStatTap(event) {
        const key = event.currentTarget.dataset && event.currentTarget.dataset.key;
        if (key === 'courses') {
            wx.navigateTo({ url: '/pages/grid/grid' });
            return;
        }
        if (key === 'periods') {
            wx.navigateTo({ url: '/pages/settings/settings?focus=periods' });
            return;
        }
        if (key === 'imports') {
            wx.navigateTo({ url: '/pages/imports/imports' });
        }
    },

    goScopes() {
        wx.navigateTo({ url: '/pages/scopes/scopes' });
    },

    goSettings() {
        wx.navigateTo({ url: '/pages/settings/settings' });
    },

    goRecycle() {
        wx.navigateTo({ url: '/pages/recycle/recycle' });
    },

    goReferences() {
        wx.navigateTo({ url: '/pages/references/references' });
    },

    goImport() {
        wx.switchTab({ url: '/pages/import/import' });
    },

    // 导出本人全部数据（4 张表）为 JSON 文件，通过微信转发保存到聊天 / 电脑。
    async exportData() {
        wx.showLoading({ title: '正在整理数据' });
        let result;
        try {
            result = await store.exportAllData();
        } catch (error) {
            result = { error: { message: (error && error.message) || '导出失败' } };
        }
        wx.hideLoading();
        if (result.error) {
            wx.showToast({ title: result.error.message || '导出失败', icon: 'none' });
            return;
        }
        const json = JSON.stringify(result.data, null, 2);
        const fileName = '课表数据-' + S.formatDate(new Date()) + '.json';
        const filePath = wx.env.USER_DATA_PATH + '/' + fileName;
        try {
            wx.getFileSystemManager().writeFileSync(filePath, json, 'utf8');
        } catch (error) {
            wx.showToast({ title: '文件写入失败，请重试', icon: 'none' });
            return;
        }
        // 新基础库支持直接转发文件；旧版本回退为复制到剪贴板并提示。
        if (typeof wx.shareFileMessage === 'function') {
            wx.shareFileMessage({
                filePath: filePath,
                fileName: fileName,
                fail: () => {
                    wx.setClipboardData({
                        data: json,
                        success: () => wx.showToast({ title: '已复制到剪贴板', icon: 'none' }),
                    });
                },
            });
        } else {
            wx.setClipboardData({
                data: json,
                success: () => wx.showToast({ title: '已复制到剪贴板', icon: 'none' }),
            });
        }
    },

    // 注销：二次确认后清除云端 4 张表数据与导入文件，再退出登录。
    async deleteAccount() {
        if (this.data.deleteBusy) return;
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '注销账号并清除数据？',
                content: '将永久删除你的全部课程、作息、归属配置、导入记录和已上传的文件，无法恢复。建议先「导出我的数据」留存副本。',
                confirmText: '确认注销',
                confirmColor: '#d95050',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ deleteBusy: true });
        let result;
        try {
            const session = getApp().sessionPromise ? await getApp().ensureSession() : { data: null };
            result = await store.deleteAllData(session.data);
        } catch (error) {
            result = { error: { message: (error && error.message) || '清除失败' } };
        } finally {
            this.setData({ deleteBusy: false });
        }
        if (result.error) {
            wx.showToast({ title: result.error.message || '清除失败，请重试', icon: 'none' });
            return;
        }
        const errors = result.data.errors || [];
        if (errors.length > 0) {
            wx.showModal({
                title: '部分数据未清除',
                content: '大部分数据已删除，但有 ' + errors.length + ' 项清理失败，请稍后重试或联系支持。',
                showCancel: false,
            });
        } else {
            wx.showToast({ title: '云端数据已清除', icon: 'success' });
        }
        try {
            await cloud.auth.signOut();
        } catch (error) {
            // 数据已删除，退出失败也清本地会话，避免继续显示已删数据
        }
        getApp().resetSession();
        this.restore();
    },

    async signOut() {
        if (this.data.signOutBusy) return;
        const confirmed = await new Promise((resolve) => {
            wx.showModal({
                title: '退出登录？',
                content: '课表已保存在云端，退出后用同一个微信登录仍可查看。',
                success: res => resolve(Boolean(res.confirm)),
                fail: () => resolve(false),
            });
        });
        if (!confirmed) return;
        this.setData({ signOutBusy: true });
        let result;
        try {
            result = await cloud.auth.signOut();
        } catch (error) {
            // 网络异常时也要复位按钮，否则「退出登录」会永久禁用
            result = { error: { message: (error && error.message) || '网络异常，请稍后重试' } };
        } finally {
            this.setData({ signOutBusy: false });
        }
        if (result && result.error) {
            wx.showToast({ title: result.error.message || '退出失败', icon: 'none' });
            return;
        }
        getApp().resetSession();
        this.restore();
    },

    onRetry() {
        this.restore();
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
