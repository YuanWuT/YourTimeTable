const Session = require('../../utils/session');
const store = require('../../utils/store');

const SOURCE_META = {
    photo: { label: '拍照 / 相册识别', icon: '📷' },
    excel: { label: 'Excel / CSV 表格', icon: '📊' },
    text: { label: '粘贴文字整理', icon: '📋' },
    manual: { label: '手动录入', icon: '✍️' },
};

// created_at 是带时区的 ISO 字符串（例如 2026-11-12T09:55:34.20262+08:00）。
// 小程序 JSCore 对超过 3 位小数的秒解析不一致，直接按字符串截取，避免时区被再换算一次。
function formatTime(value) {
    const raw = String(value || '');
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})/);
    if (match) return match[1] + '-' + match[2] + '-' + match[3] + ' ' + match[4] + ':' + match[5];
    return raw.slice(0, 16) || '时间未知';
}

Page({
    data: {
        authState: 'checking',
        loading: true,
        errorText: '',
        items: [],
        totalRows: 0,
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
        const result = await store.listImports(100);
        if (result.error) {
            this.setData({ loading: false, errorText: result.error.message || '加载失败' });
            return;
        }
        const rows = result.data || [];
        const items = rows.map((row, index) => {
            const meta = SOURCE_META[row.source] || { label: row.source || '其他来源', icon: '📄' };
            return {
                id: row.id !== undefined ? row.id : index,
                label: meta.label,
                icon: meta.icon,
                fileName: row.file_name || '未记录文件名',
                rowCount: Number(row.row_count) || 0,
                timeText: formatTime(row.created_at),
                hasFile: Boolean(row.storage_path),
            };
        });
        const totalRows = rows.reduce((sum, row) => sum + (Number(row.row_count) || 0), 0);
        this.setData({ loading: false, errorText: '', items: items, totalRows: totalRows });
    },

    goImport() {
        wx.switchTab({ url: '/pages/import/import' });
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
