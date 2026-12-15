<div align="center">
  <img src="web/icon.svg" width="84" height="84" alt="StuPhoto Icon" />
  <h1>学情考核助手 (StuPhoto)</h1>
  <p><strong>纯本地离线 · 零后端 · 隐私优先的学生照片与学情信息识记系统</strong></p>
  <p>
    <a href="https://simple53.github.io/StuPhoto/">网页版 (PWA)</a> ·
    <a href="https://github.com/Simple53/StuPhoto/releases">客户端下载 (Android APK / iOS IPA)</a>
  </p>
</div>

---

## 核心特性

1. **严格隐私与纯离线运行**
   - 零后端服务、零 AI 接口、零外部 CDN 脚本、零数据上传。
   - 软件本身不含任何学生数据；您只需在本地电脑用 `uv` 运行预处理脚本打包生成单个 `.json` 数据包，再导入网页版或手机 App，所有数据仅保存在本机 `IndexedDB`。
2. **双核心练习模式**
   - **背题模式（看图翻卡）**：居中显示学生照片，下方依次列出各项信息并默认遮罩隐藏，点击相应条目逐项翻开；支持「全部显示 / 全部隐藏」以及艾宾浩斯「忘记 / 模糊 / 记得」三维记忆反馈。
   - **做题模式（看图多题挑战）**：居中显示学生照片，下方按自定义勾选的考核字段（默认考查核心 6 项：姓名、专业、籍贯、户口、是否重点关注、是否困难生；学号、性别可自由开关）生成多道智能干扰项选择题，批改后自动展开完整档案核对。
3. **错题本、收藏与抗遗忘算法**
   - 支持「全部错题」与「我的收藏」双视图。
   - 内置 **普通复习 / 错误率优先 / 艾宾浩斯抗遗忘（12h → 1天 → 2天 → 4天 → 7天）** 三种策略，支持按专业卡片分组、自选题量与断点续练。
4. **模拟抽测、多维统计与缓存迁移**
   - 支持 100% 空白独立抽测与分维度正确率剖析。
   - 支持每日自动缓存保护、轻量级 JSON 学习记录缓存导出/导入（不含照片原图，方便跨端迁移）以及应用内检查更新（仅单向拉取版本信息与安装包）。

---

## 本地数据预处理指南（使用 `uv` 管理依赖）

本工具统一使用 `uv` 管理 Python 依赖（`openpyxl`、`pillow`），**不会污染全局 Python 环境**。

### 1. 准备本地数据
- **学生照片文件夹或照片压缩包 (.zip)**：支持 `.jpg / .jpeg / .png / .webp / .bmp`，文件名支持 `学号_姓名.jpg`、`学号姓名.png`、`学号-姓名.jpg`、`学号.jpg` 等常见格式；`--photos` 可直接传入照片压缩包 `.zip`（自动解压并兼容 Windows GBK 中文文件名）。
- **学生信息 Excel (`.xlsx`) 或 CSV (`.csv`)**：
  - 基础字段：`学号`、`姓名`、`性别`、`专业`、`籍贯（省份）`、`户口（省份）`
  - 可选字段：`是否重点关注`、`是否困难生`（表格中若无这两列可自动跳过，不报错）

### 2. 运行打包脚本
在项目根目录双击 `生成题库包.bat`，或直接执行命令行：

```powershell
uv run python tools/build_student_pack.py --excel "学生名单.xlsx" --photos "学生照片文件夹" --output "stuphoto_pack.json"
```

如需生成纯虚构脱敏演示数据包体验界面：

```powershell
uv run python tools/build_student_pack.py --demo --output "demo_pack.json"
```

### 3. 导入至软件
打开网页版或手机 App，点击首页「导入本地学生数据包 (.json)」或在「设置 → 学生数据包管理」中选择生成的 `stuphoto_pack.json` 即可离线使用。

网页端也支持「CSV + 照片/zip 压缩包快捷导入」：在快捷导入弹窗中选择 CSV 名单，照片处可直接选择照片压缩包 `.zip`（或继续多选照片），浏览器会在本地解压、压缩并写入 IndexedDB，全程零上传。

---

## 多端使用方式

- **网页版 / PWA**：访问在线页面或本地静态托管，支持添加到手机主屏幕全屏离线运行。
- **Android 手机**：前往 [Releases](https://github.com/Simple53/StuPhoto/releases) 下载 `StuPhoto-vX.Y.Z.apk` 安装，支持应用内更新与本地自动缓存。
- **Apple iOS**：下载 `StuPhoto-vX.Y.Z-ios.ipa` 侧载安装，或使用 Safari 打开网页版「添加到主屏幕」。
