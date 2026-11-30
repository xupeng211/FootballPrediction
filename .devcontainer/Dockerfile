# =============================================================================
# FootballPrediction - 全程容器化开发环境
# =============================================================================
# 版本: V170.000-dev
# 基础镜像: Python 3.11 + Node.js 20 LTS
# 特性: 热更新、国内镜像源加速、完整开发工具链
# =============================================================================

FROM python:3.11-slim-bookworm

# -----------------------------------------------------------------------------
# 阶段 1: 系统依赖安装（使用阿里云镜像源）
# -----------------------------------------------------------------------------
ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Asia/Shanghai
ARG APT_MIRROR_HOST=mirrors.aliyun.com
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG http_proxy
ARG https_proxy
ARG NO_PROXY
ARG no_proxy

ENV HTTP_PROXY=${HTTP_PROXY} \
    HTTPS_PROXY=${HTTPS_PROXY} \
    http_proxy=${http_proxy} \
    https_proxy=${https_proxy} \
    NO_PROXY=${NO_PROXY} \
    no_proxy=${no_proxy}

# 默认替换为国内镜像源；CI 可显式传入 deb.debian.org 保持官方源
RUN if [ "$APT_MIRROR_HOST" != "deb.debian.org" ]; then \
        sed -i "s/deb.debian.org/${APT_MIRROR_HOST}/g" /etc/apt/sources.list.d/debian.sources && \
        sed -i "s/security.debian.org/${APT_MIRROR_HOST}/g" /etc/apt/sources.list.d/debian.sources; \
    fi

# 安装系统依赖（编译环境、Git、vim、网络工具）
RUN apt-get update && apt-get install -y --no-install-recommends \
    # 编译工具链
    build-essential \
    gcc \
    g++ \
    make \
    # 数据库客户端库
    libpq-dev \
    libpq5 \
    # 网络工具
    curl \
    wget \
    netcat-openbsd \
    iputils-ping \
    # 版本控制
    git \
    git-lfs \
    # 编辑器
    vim \
    nano \
    # 进程管理
    htop \
    procps \
    # Stage D 文件权限回归
    acl \
    # ============================================================
    # V172-L2-04: 浏览器环境补全（Turnstile 绕过）
    # ============================================================
    # 字体库（Canvas 指纹必需）
    fonts-liberation \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    fonts-dejavu-core \
    fonts-freefont-ttf \
    fontconfig \
    # Playwright 完整依赖（避免渲染降级）
    libnss3 \
    libnss3-tools \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    # 图形渲染支持
    libgl1 \
    libglx0 \
    libegl1 \
    # 清理缓存
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean \
    # 刷新字体缓存
    && fc-cache -fv

# -----------------------------------------------------------------------------
# 阶段 2: Node.js 20 LTS 安装（使用 NodeSource 镜像）
# -----------------------------------------------------------------------------
ENV NODE_VERSION=20

# 安装 Node.js 20 LTS (使用 NodeSource，通过代理加速)
RUN set -eux; \
    if curl -fsSL https://deb.nodesource.com/setup_${NODE_VERSION}.x | bash -; then \
        apt-get install -y nodejs; \
    else \
        apt-get update; \
        apt-get install -y nodejs npm; \
    fi; \
    if ! command -v npm >/dev/null 2>&1; then \
        apt-get update; \
        apt-get install -y npm; \
    fi; \
    rm -rf /var/lib/apt/lists/*

# 配置 npm 使用淘宝镜像
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "${NPM_REGISTRY}"

# 安装全局开发工具
RUN npm install -g \
    typescript \
    ts-node \
    prettier \
    nodemon \
    pnpm

# 验证 Node.js 安装
RUN node --version && npm --version

# -----------------------------------------------------------------------------
# 阶段 3: Python 环境配置（使用阿里云 pip 镜像）
# -----------------------------------------------------------------------------
WORKDIR /app

# 创建虚拟环境
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# 复制 Python 依赖清单，确保 docker-compose 开发容器也具备项目运行依赖
COPY requirements.txt pyproject.toml /tmp/python-deps/
COPY mcp_servers/requirements.txt /tmp/python-deps/mcp_servers-requirements.txt

# 配置 pip 使用阿里云镜像
ARG PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/
ARG PIP_TRUSTED_HOST=mirrors.aliyun.com
RUN pip config set global.index-url "${PIP_INDEX_URL}" && \
    pip config set install.trusted-host "${PIP_TRUSTED_HOST}"

# 安装项目依赖和额外开发工具
ARG PIP_FALLBACK_INDEX_URL=https://pypi.org/simple/
ARG UVLOOP_VERSION=0.22.1
RUN pip install --no-cache-dir --upgrade pip setuptools wheel && \
    pip install --no-cache-dir --index-url "${PIP_FALLBACK_INDEX_URL}" "uvloop==${UVLOOP_VERSION}" && \
    pip install --no-cache-dir \
    -r /tmp/python-deps/requirements.txt \
    -r /tmp/python-deps/mcp_servers-requirements.txt \
    ipython \
    ipdb \
    bandit \
    pre-commit \
    ruff \
    mypy

# -----------------------------------------------------------------------------
# 阶段 4: 环境变量配置
# -----------------------------------------------------------------------------
# Python 配置
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONHASHSEED=random \
    PIP_NO_CACHE_DIR=1

# Node.js 配置
ENV NODE_ENV=development \
    NODE_OPTIONS="--max-old-space-size=4096"

# Docker 环境标识
ENV DOCKER_ENV=true \
    DOCKER_DEV_CONTAINER=true

# 代理环境变量（预留接口，容器内使用）
ENV HTTP_PROXY=${HTTP_PROXY} \
    HTTPS_PROXY=${HTTPS_PROXY} \
    NO_PROXY=${NO_PROXY} \
    http_proxy=${http_proxy} \
    https_proxy=${https_proxy} \
    no_proxy=${no_proxy}

# 时区
ENV TZ=Asia/Shanghai

# -----------------------------------------------------------------------------
# 阶段 5: Playwright 浏览器（可选，用于数据采集）
# -----------------------------------------------------------------------------
# 注意：Playwright 浏览器较大，首次构建需要时间
# 如需禁用，设置环境变量: INSTALL_PLAYWRIGHT=false
ARG INSTALL_PLAYWRIGHT=true
ARG PLAYWRIGHT_DOWNLOAD_HOST
ARG PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST
ENV PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST} \
    PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST=${PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST}
RUN if [ "$INSTALL_PLAYWRIGHT" = "true" ]; then \
    pip install --no-cache-dir playwright && \
    playwright install chromium --with-deps; \
    fi

# -----------------------------------------------------------------------------
# 阶段 6: 工作目录和权限
# -----------------------------------------------------------------------------
WORKDIR /app

# 开发容器也必须通过仓库 lockfile 安装项目 Node runtime 依赖。compose
# 会将 /app/node_modules 作为容器卷挂载；新卷会从这里的已验证依赖树初始化。
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

# 创建必要的目录
RUN mkdir -p /app/logs /app/data /app/model_zoo /app/.cache

# 设置 Git 配置（开发环境）
RUN git config --global core.autocrlf input && \
    git config --global core.eol lf && \
    git config --global init.defaultBranch main && \
    git config --global pull.rebase false

# -----------------------------------------------------------------------------
# 阶段 7: 健康检查
# -----------------------------------------------------------------------------
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD python -c "import sys; sys.exit(0)" || exit 1

# -----------------------------------------------------------------------------
# 阶段 8: Tini init 系统 (V175 僵尸进程治理)
# -----------------------------------------------------------------------------
# 安装 tini 作为 PID 1，自动回收孤儿进程
RUN apt-get update && apt-get install -y --no-install-recommends tini && \
    rm -rf /var/lib/apt/lists/*

# tini 作为 entrypoint，确保僵尸进程被正确回收
ENTRYPOINT ["/usr/bin/tini", "--"]

# -----------------------------------------------------------------------------
# 阶段 9: 默认命令
# -----------------------------------------------------------------------------
# 开发模式：保持容器运行
CMD ["sleep", "infinity"]
