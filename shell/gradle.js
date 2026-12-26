/* 调用 android/gradlew 的薄包装。
 * npm 脚本里写 "cd android && gradlew assembleRelease" 在 Windows 上会踩
 * cmd 解析与路径转义的坑，这里统一用 spawnSync 指定 cwd，跨平台一致。
 * 首次运行会由 Gradle Wrapper 自己下载 Gradle 发行包（约 150 MB），慢但只需一次。
 */
const { spawnSync } = require("child_process");
const path = require("path");

/* 任务枚举白名单：调用方（build_apk.py）只用 assembleRelease。
   可执行程序与参数数组全部字面量化，task 只控制走哪个字面量分支（Mimosa L3）。 */
const task = process.argv[2] || "";
if (task !== "assembleRelease" && task !== "assembleDebug") {
  console.error("用法：node gradle.js <assembleRelease|assembleDebug>");
  process.exit(1);
}

const cwd = path.join(__dirname, "android");

let r;
if (task === "assembleRelease") {
  if (process.platform === "win32") {
    r = spawnSync("cmd.exe", ["/d", "/s", "/c", "gradlew.bat", "assembleRelease"], { cwd, stdio: "inherit" });
  } else {
    r = spawnSync("./gradlew", ["assembleRelease"], { cwd, stdio: "inherit" });
  }
} else {
  if (process.platform === "win32") {
    r = spawnSync("cmd.exe", ["/d", "/s", "/c", "gradlew.bat", "assembleDebug"], { cwd, stdio: "inherit" });
  } else {
    r = spawnSync("./gradlew", ["assembleDebug"], { cwd, stdio: "inherit" });
  }
}
process.exit(r.status === null ? 1 : r.status);
