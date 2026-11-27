// 入库的静态冒烟校验：无需外部依赖，node tests/smoke.js 即可运行。
// 覆盖 JS 语法、app.json 页面注册、sitemap 白名单、隐私清单、关键文件存在。
// 不联网、不写文件，适合 PR 前与另一台电脑 clone 后本地执行。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
let fail = 0;

function check(name, ok, detail) {
    if (ok) {
        pass += 1;
        console.log('PASS ' + name);
    } else {
        fail += 1;
        console.log('FAIL ' + (detail ? name + ' —— ' + detail : name));
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function walk(dir, ext, out) {
    out = out || [];
    fs.readdirSync(dir).forEach(name => {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) {
            if (name !== 'node_modules' && name !== 'miniprogram_npm' && name !== 'tests') walk(full, ext, out);
        } else if (name.endsWith(ext)) {
            out.push(full);
        }
    });
    return out;
}

// 1. JS 语法
walk(ROOT, '.js').forEach(file => {
    try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
        check('js syntax ' + path.relative(ROOT, file), true);
    } catch (error) {
        check('js syntax ' + path.relative(ROOT, file), false, String(error.stderr || error.message));
    }
});

// 2. JSON 合法性
const jsonFiles = ['app.json', 'sitemap.json', 'project.config.json', 'package.json', '.wbapp_4PAcxfFnvI1BM8NLK5FI9m.privacy.json'];
jsonFiles.forEach(rel => {
    try {
        JSON.parse(read(rel));
        check('json ' + rel, true);
    } catch (error) {
        check('json ' + rel, false, error.message);
    }
});

// 3. app.json 里注册的页面文件都存在
const app = JSON.parse(read('app.json'));
(app.pages || []).forEach(page => {
    const js = path.join(ROOT, page + '.js');
    const wxml = path.join(ROOT, page + '.wxml');
    check('page files ' + page, fs.existsSync(js) && fs.existsSync(wxml));
});

// 4. sitemap 白名单：首页 allow，其余 disallow
const sitemap = JSON.parse(read('sitemap.json'));
const allow = (sitemap.rules || []).filter(r => r.action === 'allow').map(r => r.page);
const hasWildcardAllow = allow.indexOf('*') >= 0;
check('sitemap 不全量开放索引', !hasWildcardAllow, '存在 allow "*"');
check('sitemap 首页可索引', allow.indexOf('pages/index/index') >= 0);

// 5. 隐私清单存在且非空
try {
    const privacy = JSON.parse(read('.wbapp_4PAcxfFnvI1BM8NLK5FI9m.privacy.json'));
    check('隐私清单非空', Boolean(privacy && Object.keys(privacy).length > 0));
} catch (error) {
    check('隐私清单非空', false, error.message);
}

// 6. 关键模块存在
['utils/store.js', 'utils/session.js', 'utils/scopes.js', 'utils/workbuddy-data-access.js'].forEach(rel => {
    check('module ' + rel, fs.existsSync(path.join(ROOT, rel)));
});

console.log('\nRESULT pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
