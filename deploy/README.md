# 独立部署 Overleaf CE

只需复制整个 `deploy/` 目录（含隐藏文件和 `config/`）。使用本分支发布的公开 GHCR 镜像，无需克隆源码、登录 GitHub、安装 Node.js 或运行本地构建。以下命令都在这个目录中执行，仓库根目录的 Compose 和 `.env` 属于另一套环境。

## 首次启动

适用于 Linux x86-64、Bash、OpenSSL、Docker Engine 和支持 `config --environment`、`up --wait` 的 Docker Compose 插件。主机需能访问 GHCR 和 Docker Hub。请使用有权连接 Docker 的同一用户执行命令。

新部署默认启用[沙箱编译](#沙箱编译)，需要本机 Linux Docker Engine 和 `/var/run/docker.sock`。仅在信任所有用户且需要普通编译时，首次运行 `./init.sh` 前先将 `.env.example` 复制为 `.env`，设置 `ENABLE_SANDBOX=false`。

如需 Windows 字体，请在启动前[自行提取并放入 winfonts/](#可选的-windows-字体)。不使用时可留空。

```bash
cd deploy
./init.sh
docker compose pull
docker compose up -d --wait
docker compose ps
```

1. 首次运行 `./init.sh` 从 `.env.example` 创建权限为 `600` 的 `.env`，生成邀请、会话和 Git OAuth 三个独立密钥。已有配置会保留。自定义部署时，先编辑 `.env`，再执行一次 `./init.sh`，然后启动。
2. 默认打开 [首次管理员注册](http://127.0.0.1:8080/launchpad)，设置邮箱和密码，再到 [登录页](http://127.0.0.1:8080/login) 登录。有管理员后注册入口会关闭。`OVERLEAF_ADMIN_EMAIL` 只是站点联系邮箱，修改它不会更改登录账号。
3. 新建空白项目，点击编译，确认能看到 PDF。远程主机可先用 `ssh -L 8080:127.0.0.1:8080 用户名@服务器` 转发端口，在开放网站前完成管理员注册。

默认监听本机回环地址。**仅向可信用户开放**。未启用沙箱时，LaTeX 在应用容器内执行，可以访问容器文件、网络和环境变量。默认未配置邮件发送。

## 常用配置

| 在 `.env` 中修改 | 作用 |
| --- | --- |
| `COMPOSE_PROJECT_NAME` | 默认 `overleaf-ce`。同机部署多套时，分别设置不同的项目名、端口和数据目录。 |
| `DATA_DIR` | 默认 `./data`。支持以 `./` 开头的相对路径或绝对路径。切换路径不会自动迁移数据。 |
| `OVERLEAF_BIND_IP`、`OVERLEAF_PORT` | 默认 `127.0.0.1:8080`。若已有开发站点占用端口，可将端口改为 `8081`。 |
| `OVERLEAF_SITE_URL` | 留空时使用 `http://127.0.0.1:<端口>`。远程访问请设为用户实际访问的完整地址，如 `https://latex.example.org`，Git 克隆地址也会使用它。 |
| `OVERLEAF_APP_NAME`、`OVERLEAF_SITE_LANGUAGE` | 站点名称和默认语言。默认使用英文（`en`），简体中文可设为 `zh-CN`。 |
| `ENABLE_GIT_BRIDGE` | 默认 `true`。关闭后保留数据，停止 Git 服务并移除网页集成。 |
| `ENABLE_SANDBOX` | 默认 `true`，每个项目在独立容器中编译。设为 `false` 可改用应用容器内编译。 |

反向代理部署时，保留回环绑定或限制来源，在代理上配置 TLS、WebSocket、Host 和 `X-Forwarded-Proto` 转发。全站 HTTPS 时取消 `OVERLEAF_SECURE_COOKIE=true` 的注释。使用 HTTP 时请删除或注释此项，应用会把字符串 `false` 也视为启用。

每次修改配置、复制到新路径或切换开关后执行下列命令。脚本会重算 `COMPOSE_FILE` 和沙箱路径，避免手工拼接多个 `-f`。请确认项目名仅属于本实例，`--remove-orphans` 会移除该项目已停用的服务。

```bash
./init.sh
docker compose config --services
docker compose up -d --wait --remove-orphans
```

### 可选的 SMTP 发信

首次运行 `./init.sh` 时，生成的 `.env` 中有六个空白邮件配置项。升级旧部署时，脚本只补充缺少的字段，保留已填写的值。全部留空即可关闭发信。

如需发送项目邀请、密码重置等邮件，请按服务商提供的参数填写以下六项。

| 配置项 | 填写内容 |
| --- | --- |
| `OVERLEAF_EMAIL_FROM_ADDRESS` | 服务商允许使用的发件地址 |
| `OVERLEAF_EMAIL_SMTP_HOST` | SMTP 服务器域名 |
| `OVERLEAF_EMAIL_SMTP_PORT` | SMTP 端口，常见为 `465` 或 `587` |
| `OVERLEAF_EMAIL_SMTP_SECURE` | 连接时即使用 TLS 通常填 `true`（465），使用 STARTTLS 通常填 `false`（587） |
| `OVERLEAF_EMAIL_SMTP_USER` | SMTP 登录名，通常为完整邮箱地址 |
| `OVERLEAF_EMAIL_SMTP_PASS` | 客户端密码或授权码，建议用单引号包裹，避免 `$` 等字符被 Compose 解析 |

修改后运行 `./init.sh`，再执行 `docker compose up -d --wait --remove-orphans`。脚本检查配置是否完整，并自动选择是否加载 `docker-compose.smtp.yml`，不会登录邮件服务器或发送测试邮件。启用后可用管理员账号访问 `/launchpad`，向自己的邮箱发送测试邮件。对外发信前请将 `OVERLEAF_SITE_URL` 设置为收件人可访问的站点地址。

### Git Bridge

默认启用。打开账户设置生成 Git Token，然后从项目的 Git 集成窗口复制克隆地址。

```bash
git clone http://git@127.0.0.1:8080/git/<项目ID>
```

将示例中的 `<项目ID>` 替换为实际值。用户名为 `git`，密码提示中输入 **Overleaf Git Token**。不要将令牌写入 URL 或命令历史。远程传输请使用 HTTPS。Git Bridge、MongoDB、Redis 均不单独发布宿主机端口。

### 中文和参考文献

按本版 `server-ce/Dockerfile-base` 构建的应用镜像和沙箱编译镜像均预装 `ctex`、中文字体、`biblatex`、Biber、`csquotes` 及 GB/T 7714 样式。中文项目建议在项目设置中选择 **XeLaTeX**。使用 `biblatex` 时，上传项目引用的 `.bib` 文件，Overleaf 会通过 `latexmk` 自动运行 Biber。

升级旧部署时需要拉取并重建容器。可用下列命令确认当前镜像已包含所需宏包。若仍找不到文件，请检查所用镜像是否已包含本次更新。

```bash
docker compose exec sharelatex sh -c 'kpsewhich ctex.sty && kpsewhich biblatex.sty && biber --version'
# 启用沙箱时，还要检查实际编译镜像
docker compose run --rm --no-deps texlive sh -c 'kpsewhich ctex.sty && kpsewhich biblatex.sty && biber --version'
```

### 可选的 Windows 字体

部署包不附带 Windows 字体。请根据字体许可，从自己的 Windows 系统（通常为 `C:\Windows\Fonts`）提取所需的 `.ttf`、`.ttc` 或 `.otf` 文件，放到 `deploy/winfonts/`。确保容器内的 UID 33 可以读取这些文件和访问目录。该目录下的字体已被 Git 忽略，迁移时请单独准备。

普通编译和沙箱编译都会只读挂载该目录，无需重建镜像。使用 XeLaTeX 时可通过 `fontspec` 按字体族名选择字体，例如 `\setmainfont{Times New Roman}`。如果是升级已有部署，先运行 `./init.sh`，再执行 `docker compose up -d --wait --remove-orphans` 应用挂载配置。增删字体后请从头重新编译项目。

### 沙箱编译

初始化会保留已有 `.env` 的设置。若旧部署使用普通编译，将 `ENABLE_SANDBOX` 改为 `true`，依次运行 `./init.sh`、`docker compose pull` 和 `docker compose up -d --wait --remove-orphans`。沙箱使用本机 `/var/run/docker.sock` 和可绑定挂载的宿主机路径。请勿使用远程 Docker 上下文。

- 独立的 `clsi` 编译服务以 UID 33 运行，并接入 Docker 套接字。应用容器不挂载该套接字。持有套接字的服务能控制宿主机 Docker，请限制主机访问权限。
- `texlive` 只检查编译镜像内的 `latexmk`，完成后显示 `Exited (0)` 属正常现象。实际编译使用按项目启动的容器。
- 需要更多宏包时，将 `OVERLEAF_TEXLIVE_IMAGE` 改为包含所需宏包、字体和工具的兼容编译镜像。镜像需允许 UID 33 运行、支持直接执行 `latexmk`，并避免强制指定入口程序。该变量只在沙箱模式下生效。

## 数据、备份和恢复

`DATA_DIR` 下的 `overleaf/` 保存项目文件与历史，`mongodb/` 保存账户和项目元数据，`redis/` 保存 Redis 持久化文件，`git-bridge/` 保存 Git 仓库缓存。停止或删除 Compose 容器不会删除这些绑定目录。请一并备份 `.env` 和整个数据目录，避免丢失密钥。不要提交或分享 `.env`、备份或完整的 `docker compose config` 输出。

以下示例使用默认的 `./data`。备份应在没有编译任务时执行，使用能读取全部容器文件的权限。自定义数据路径时请相应调整归档范围。

```bash
umask 077
mkdir -p backups
docker compose down
sudo tar --numeric-owner -czf - .env data > "backups/overleaf-$(date +%Y%m%d-%H%M%S).tar.gz"
docker compose up -d --wait
```

恢复时先停止旧实例，将相同版本的部署文件复制到**新的空目录**，在新目录执行以下命令。不要覆盖正在运行的数据库。若迁移到其他主机，确认 `.env` 所有者和数据路径正确。

```bash
sudo tar --numeric-owner -xzf /path/to/backup.tar.gz
sudo chown "$(id -u):$(id -g)" .env
./init.sh
docker compose up -d --wait
```

登录原账号，检查已有项目、PDF 编译及 Git 克隆。若初始化提示已有数据库但缺少密钥，请先找回对应的 `.env`。

## 升级和排查

升级前先备份并记录 `docker compose images` 和当前镜像摘要。默认镜像使用 `latest`，会随主分支更新。需要可复现部署时将 `.env` 中的镜像值替换为完整的 `ghcr.io/所有者/镜像名@sha256:摘要`。升级部署文件时保留 `.env` 和数据目录，对照新模板补充配置。

```bash
./init.sh
docker compose pull
docker compose up -d --wait --remove-orphans
docker compose ps -a
```

启动异常时使用 `docker compose logs --tail 100 sharelatex mongo redis`。启用了可选服务时也可单独查看 `git-bridge` 或 `clsi`。MongoDB 首次启动会初始化单节点副本集，应用会等它选出可写主节点。数据库迁移后如需回滚，使用原镜像和升级前的整套备份。
