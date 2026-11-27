// 会话结果的统一判定：把「未登录」与「会话获取失败」分开处理。
// 网络异常 / 服务不可用时若当成未登录，会 resetSession 并把用户赶到登录面板，
// 弱网下反复登录也进不去，且真正的错误信息被丢弃。

// 判断是否为「确实未登录」：既没有 error，也没有 session 数据。
// 只有这种情况才该跳登录面板。
function isSignedOut(result) {
    return Boolean(result) && !result.error && !result.data;
}

// 判断是否为「会话获取失败」：带 error（含 code=SESSION_FETCH_FAILED）。
function isFetchFailed(result) {
    return Boolean(result && result.error);
}

// 从会话结果里取可展示的错误文案。
function errorMessage(result, fallback) {
    if (result && result.error && result.error.message) return result.error.message;
    return fallback || '暂时无法连接云端，请稍后重试';
}

// 页面 restore 的通用分支，返回三种状态之一：
//   'signed-out' —— 真未登录，调用方应 resetSession 并显示登录面板
//   'error'      —— 会话获取失败，保留登录态、展示错误卡片与「重新加载」
//   'signed-in'  —— 正常，继续加载数据
function statusOf(result) {
    if (isFetchFailed(result)) return 'error';
    if (isSignedOut(result)) return 'signed-out';
    return 'signed-in';
}

module.exports = { isSignedOut, isFetchFailed, errorMessage, statusOf };
