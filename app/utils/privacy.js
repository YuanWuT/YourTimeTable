// 微信小程序隐私协议授权中枢。
// 注意：wx.onNeedPrivacyAuthorization 是“替换式”监听，重复注册只有最后一个生效，
// 所以这里只在 app.js 里初始化一次；各页面通过 privacy-dialog 组件订阅状态即可。

var AGREE_BUTTON_ID = 'privacy-agree-btn';

var state = {
    visible: false,
    privacyContractName: '《用户隐私保护指引》',
    referrer: '',
};

var subscribers = [];
var pendingResolves = [];
var initialized = false;

function notify() {
    var snapshot = {
        visible: state.visible,
        privacyContractName: state.privacyContractName,
        referrer: state.referrer,
    };
    subscribers.forEach(function (listener) {
        try {
            listener(snapshot);
        } catch (error) {
            console.warn('[privacy] subscriber failed', error);
        }
    });
}

function handleNeedAuthorization(resolve, eventInfo) {
    if (typeof resolve === 'function') pendingResolves.push(resolve);
    if (eventInfo && eventInfo.referrer) state.referrer = eventInfo.referrer;
    state.visible = true;
    notify();
}

function init() {
    if (initialized) return;
    initialized = true;
    if (typeof wx !== 'undefined' && typeof wx.onNeedPrivacyAuthorization === 'function') {
        wx.onNeedPrivacyAuthorization(handleNeedAuthorization);
    }
}

// 主动查询微信侧是否已记录用户同意；未同意时把弹窗状态置为可见。
// 低版本基础库没有该接口，此时微信也不会拦截隐私接口，直接视为无需弹窗。
function checkSetting() {
    if (typeof wx === 'undefined' || typeof wx.getPrivacySetting !== 'function') {
        return Promise.resolve(false);
    }
    return new Promise(function (resolve) {
        wx.getPrivacySetting({
            success: function (res) {
                if (res && res.needAuthorization) {
                    if (res.privacyContractName) state.privacyContractName = res.privacyContractName;
                    state.visible = true;
                    notify();
                    resolve(true);
                    return;
                }
                resolve(false);
            },
            fail: function () {
                resolve(false);
            },
        });
    });
}

function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    subscribers.push(listener);
    listener({
        visible: state.visible,
        privacyContractName: state.privacyContractName,
        referrer: state.referrer,
    });
    return function () {
        var index = subscribers.indexOf(listener);
        if (index >= 0) subscribers.splice(index, 1);
    };
}

function openContract() {
    if (typeof wx === 'undefined' || typeof wx.openPrivacyContract !== 'function') {
        wx.showToast({ title: '当前微信版本不支持查看隐私协议', icon: 'none' });
        return;
    }
    wx.openPrivacyContract({
        fail: function () {
            wx.showToast({ title: '暂时无法打开隐私协议', icon: 'none' });
        },
    });
}

function resolvePending(payload) {
    var list = pendingResolves.slice();
    pendingResolves = [];
    list.forEach(function (resolve) {
        try {
            resolve(payload);
        } catch (error) {
            console.warn('[privacy] resolve failed', error);
        }
    });
}

function agree() {
    // 必须在 button 的 bindagreeprivacyauthorization 事件触发后调用，
    // 并传回同一个按钮 id，基础库会校验用户确实点击过该按钮。
    resolvePending({ buttonId: AGREE_BUTTON_ID, event: 'agree' });
    state.visible = false;
    state.referrer = '';
    notify();
}

function disagree() {
    resolvePending({ event: 'disagree' });
    state.visible = false;
    state.referrer = '';
    notify();
}

module.exports = {
    init: init,
    checkSetting: checkSetting,
    subscribe: subscribe,
    openContract: openContract,
    agree: agree,
    disagree: disagree,
};
