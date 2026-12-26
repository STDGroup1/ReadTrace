# 阅迹 ReadTrace

> 记录读过的书，写下阅读的日子。

一个**单机优先**的阅读记录 App：HTML/CSS/JS 前端（零依赖、零外部 CDN、离线可用）
+ Capacitor 打的 Android 壳 + 一份腾讯云开发的云函数做账号与同步。
没有预置内容，书架从第一本自己添加的书开始。

**本仓库不含任何已编译的安装包，也不含任何云环境凭据** —— 想自己跑一份，
照下面六步部署到你自己的云环境即可；不想碰后端也可以只跑前端（见「只跑前端」）。

---

## 它长什么样

| 书架 | 日记 | 书单 | 我的 |
| --- | --- | --- | --- |
| 木质书柜，书脊贴封面、少量正面陈列、斜靠；按收藏自动加层 | 日历 / 时间轴两种视角，近七日书写热条，随笔无字数上限 | 卡片式书单，挑书入单、书单与书架双向 | 湖山封面身份卡、阅读足迹、自选照片、账号与同步设置 |

- **书架**：只摆在读和已钉层的已读；三档缩放（标准 / 总览 / 全景）对应至少 5 / 8 / 12 层；
  页头可按书名、作者、译者找书并定位到书脊，也可按全部 / 在读 / 已读筛选。
- **加书**：输入书名自动联想豆瓣与微信读书，补作者、译者、出版社、年份、评分和封面；
  ISBN 支持实时相机抓帧扫码、相册选图、拍照识别与非 978/979 条码过滤；也随时可手填。
- **日记**：日历与时间轴切换，近七日热条只读本地存档；封面为选传项，上传前先裁成 3:4 书封。
- **每日一签**：每天首次启动自动推荐一首诗与一张风景配图，同日重开不重复；可手动查看。
- **界面**：黑白折页应用图标，启动页、登录注册与账号流程是黑白极简界面；
  书架与主要内容页保留彩色主题及深色模式。底栏支持按住拖动选中块切页、在底栏上下滑滚动当前页；
  浮层使用玻璃胶囊与跟手回弹材质，支持系统「减少动态效果」。

封面、图标、配图与字体都在 `app/assets/` 里，随仓库分发。

---

## 六步自部署

### 第 1 步 · 注册一个云开发环境

去 [腾讯云开发](https://tcb.cloud.tencent.com/) 注册并新建一个环境（个人版免费额度够用）。
记下它的**环境 ID**（形如 `demo-xxxxxxxx`），后面两步都要用。

### 第 2 步 · 建 8 个数据库集合

在云开发控制台 →「数据库」里建这 8 个**集合**（名字必须一致，代码里是写死的）：

```
rt_users  rt_invites  rt_notes  rt_letters  rt_books  rt_booklists  rt_prefs  rt_feedback
```

权限都选「仅创建者可读写」即可 —— 服务端走管理员身份，不受这条限制。
`rt_letters` 是历史集合，当前主线已无互动/回信功能，仅在账号注销时用于清理旧数据。

### 第 3 步 · 部署云函数

把 `cloud/functions/rt-api/` 整个目录（`index.js` / `sync.js` / `mail.js` /
`package.json`，外加你自己按 `version.example.json` 复制出来的 `version.json`）
上传成一个名为 **`rt-api`** 的云函数，运行时选 **Node.js 20**，入口 `index.main`。

> `package.json` 里只有一个依赖 `@cloudbase/node-sdk`，平台会自动装。
> `sync.js` 是同步拉取与推送模块，由 `index.js` 引入，不能漏传。
> `version.json` 真身不进仓库（见 `.gitignore`）：复制 `version.example.json` 改名为
> `version.json` 再传，它只是「检查更新」用的版本元信息，写假的也无所谓。

云函数提供账号注册 / 登录 / 设备码免密 / 恢复码、书目与随笔同步、邀请码管理、
封面代理与豆瓣检索、AI 聊书和问题反馈投递等接口。

### 第 4 步 · 配环境变量

在云函数的「环境变量」里，按 `cloud/.env.example` 填。**最少填两个**：

| 变量 | 说明 |
| --- | --- |
| `RT_TOKEN_SECRET` | token 签名密钥，随便一串 40 位以上的随机字符。**没有兜底值** —— 不填的话所有要登录的接口一律拒绝 |
| `RT_ADMIN_KEY` | 管理员口令，自己定一串（看用户反馈、批量发邀请码要用） |

其余按需配置：`DEEPSEEK_API_KEY`（详情页「AI 懂这本」用，不配则提示未配置）、
`RT_TOKEN_SECRET_PREV`（换密钥时的过渡旧值，在途 token 自然过期，不踢人）、
`RT_SMTP_USER` / `RT_SMTP_PASS` / `RT_MAIL_TO` / `RT_SMTP_HOST` / `RT_SMTP_PORT`
（反馈信投递；`RT_SMTP_PASS` 填**邮箱的 SMTP 授权码**，不是登录密码 —— 不配就只落库、不发信，功能不残）。

### 第 5 步 · 填前端配置

编辑 `app/config.js`，把三个占位换成你自己环境的值：

```js
window.RT_CONFIG = {
  gatewayUrl:     "https://<你的环境ID>.api.tcloudbasegateway.com/v1/functions/rt-api/invoke",
  hostingUrl:     "https://<你的托管域名>/readtrace/",
  publishableKey: "<你环境里的可发布密钥>"
};
```

三个值的取法都写在 `app/config.js` 的注释里。**换云环境只改这一个文件。**

### 第 6 步 · 跑起来 / 打包

**只跑前端（不需要后端）**：直接用浏览器打开 `app/index.html` 就能用 ——
书架、日记、书单、每日一签都是纯本地的；只有「注册登录 / 跨设备同步 / AI 聊书 / 问题反馈」需要第 1~5 步。

**打 Android 包**：

```bash
cd shell
npm install
node sync-web.js          # 把 ../app 同步进 android/app/src/main/assets/public
npx cap sync android
cd android && ./gradlew assembleRelease
```

打包要自己的签名密钥（`shell/keystore/` 不进仓库）：用 `keytool` 生成一个 `.keystore`，
在 `shell/android/keystore.properties` 里写上路径与口令。`build.gradle` 里已经写成
「没有这个文件就跳过签名」—— 不配也能出 debug 包。

---

## 目录结构

```
app/                         前端（零依赖，双击 index.html 就能用）
  index.html  styles.css  app.js
  login.css  login-motion.js  upgrade.css  upgrade.js
  config.js                  你填的云环境地址（自部署第 5 步）
  assets/                    封面、图标、每日一签语料与配图、字体
cloud/functions/rt-api/      云函数：账号 / 同步 / 邀请码 / 封面代理 / 反馈投递
  index.js  sync.js  mail.js  package.json
shell/                       Capacitor Android 工程
```

## 关于互动功能

写给书中人的信与自动回信已从主线移除（旧版 `rt_letters` 集合仅保留用于账号注销时清理历史数据）。
本仓库不含任何模型提示词或服务端回复引擎代码。

## 许可

[MIT](LICENSE)。
