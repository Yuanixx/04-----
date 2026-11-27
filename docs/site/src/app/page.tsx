/**
 * @file page.tsx
 * @brief 文档站首页：入口卡片与状态总览。
 * @description 展示章节库入口与构建状态板；数据来自 site-data 的静态产物。
 */
/**
 * 首页：事实、状态、管线、领域、流程图谱、资料库。
 * 数字与列表从构建期数据（site-data.json）派生；页面标语中的
 * 人工策划项（hero-facts 等）来源见 01-项目手册/02-实现状态.md 与验收矩阵。
 */
import Link from 'next/link';
import { FlowGallery } from '@/components/flow-gallery';
import { Library } from '@/components/library';
import { Pipeline } from '@/components/pipeline';
import { StatusBoard } from '@/components/status-board';
import { Ticker } from '@/components/ticker';
import { siteData } from '@/lib/site-data';

function PlateHeader({
  number,
  title,
  note,
}: {
  number: string;
  title: string;
  note: string;
}): React.ReactElement {
  return (
    <header className="plate-head">
      <div>
        <span className="plate-num">{number}</span>
        <h2>{title}</h2>
      </div>
      <p>{note}</p>
    </header>
  );
}

export default function HomePage(): React.ReactElement {
  const { facts, totals, domains, statusTotals, pipeline } = siteData;

  // WHY: 召回数从构建期 pipeline 的召回阶段（03「多路候选生成（召回）」）派生，
  // sub 字段以 " · " 分隔的 7 个召回名即路数；不另设常量，避免与数据源漂移。
  const recallStage = pipeline.find((stage) => stage.name.includes('召回'));
  const recallCount = recallStage ? recallStage.sub.split(' · ').length : 0;

  const statCells = [
    { value: String(totals.documents), label: '篇文档' },
    { value: String(totals.domains), label: '个业务域' },
    { value: String(recallCount), label: '路召回' },
    { value: facts.ts, label: 'TS 用例通过' },
    { value: facts.web, label: 'Web E2E 通过' },
    { value: facts.ml, label: 'ML 用例通过' },
  ];

  return (
    <main className="home-view">
      <section className="shell hero">
        <div className="hero-aside" aria-hidden="true">
          <span>KNOWLEDGE</span>
          <span>{totals.documents} DOCS</span>
          <span>SOURCE: MARKDOWN</span>
        </div>
        <div className="hero-main">
          <p className="hero-tagline">
            <span className="live-dot" aria-hidden="true" />
            MOMENT · 内容社区与推荐系统知识中枢
          </p>
          <h1 className="hero-title">
            理解，从
            <em>默认主链</em>
            开始。
          </h1>
          <p className="lead">
            内容与交互进入统一契约，经过七路召回、排序与重排，形成稳定
            Feed，再回流成训练与发布证据。设计规范是目标，不代表已经实现。
          </p>
          <p className="hero-facts">
            <span>七路召回 · min-max 归一化 · 去重后 ≤ 3,000 条</span>
            <span>50D 粗排 → 500D 精排 → MMR 重排</span>
            <span>PIT 样本 · shadow/canary · 无 champion</span>
          </p>
          <div className="hero-links">
            <Link href="/#plate-library">进入文档库 →</Link>
            <Link href="/#plate-flows">流程图谱 →</Link>
          </div>
        </div>
        <aside className="hero-margin-note" aria-label="状态速览">
          <dl>
            <div>
              <dt>已实现</dt>
              <dd>{statusTotals.ok} ✅</dd>
            </div>
            <div>
              <dt>基线</dt>
              <dd>{statusTotals.partial} 🔶</dd>
            </div>
            <div>
              <dt>未实现</dt>
              <dd>{statusTotals.none} ⬜</dd>
            </div>
          </dl>
          <p>符号计数来自 01-项目手册/02-实现状态.md</p>
        </aside>
      </section>

      <Ticker />

      <section className="stat-band" aria-label="关键数字">
        {statCells.map((cell) => (
          <div className="stat-cell" key={cell.label}>
            <b>{cell.value}</b>
            <span>{cell.label}</span>
          </div>
        ))}
      </section>

      <section className="shell plate" id="plate-path">
        <PlateHeader
          number="PLATE 01 · DEFAULT PATH"
          title="默认主链"
          note="一条路径贯穿全部文档，其余都是这条链上的细节"
        />
        <Pipeline />
      </section>

      <section className="shell plate" id="plate-status">
        <PlateHeader
          number="PLATE 02 · STATUS"
          title="当前状态"
          note="按域统计 ✅ 已实现 · 🔶 基线 · ⬜ 未实现，证据以验收矩阵为准"
        />
        <StatusBoard />
      </section>

      <section className="shell plate" id="plate-domains">
        <PlateHeader
          number="PLATE 03 · DOMAINS"
          title="领域清单"
          note="9 个业务域的目标设计，按域阅读而不是按文件树漫游"
        />
        <div className="domain-list">
          {domains.map((domain, index) => (
            <Link className="domain-row" key={domain.dir} href="/docs/04-设计规范--README">
              <span className="dr-no">{String(index + 1).padStart(2, '0')}</span>
              <span className="dr-name">{domain.name}</span>
              <span className="dr-desc">{domain.desc || '目标设计文档，不代表已实现。'}</span>
              <span className="dr-count">{domain.count} 篇</span>
            </Link>
          ))}
        </div>
      </section>

      <section className="shell plate" id="plate-flows">
        <PlateHeader
          number="PLATE 04 · FLOWS"
          title="流程图谱"
          note="四张流程图的当前口径，灰色虚线为历史目标设计"
        />
        <FlowGallery />
      </section>

      <section className="shell plate" id="plate-library">
        <PlateHeader number="PLATE 05 · LIBRARY" title="全部文档" note="点击任意文档在站内阅读器中打开" />
        <Library searchInputId="library-search" />
      </section>

      <section className="shell plate" id="plate-run">
        <PlateHeader number="PLATE 06 · RUN" title="开始运行" note="完整命令与证据以验收矩阵为准" />
        <div className="commands">
          <div className="cmd-block">
            <div className="cmd-head">
              <span className="dot" aria-hidden="true" />
              启动基础设施与后端<code>第一次启动</code>
            </div>
            <pre>{`# 1. 从 .env.example 创建 .env，写入两把不同的 32+ 字节 JWT secret
# 2. 启动 PostgreSQL / Redis / Kafka
docker compose --env-file .env \\
  -f infra/docker/docker-compose.yml \\
  -p recsys up -d postgres redis zookeeper kafka

# 3. 启动 TS 后端
Set-Location backend/ts-app
npm ci
npm run dev`}</pre>
          </div>
          <div className="cmd-block">
            <div className="cmd-head">
              <span className="dot" aria-hidden="true" />
              启动 Web 与 Admin<code>用户端</code>
            </div>
            <pre>{`# Web（同源 API，端口 3000）
Set-Location ../../frontend/apps/web
npm ci
npm run dev -- --hostname 0.0.0.0

# Admin（端口 3001）
Set-Location ../../frontend
pnpm --dir apps/admin dev -- --host 0.0.0.0

# 后端健康检查
Invoke-WebRequest http://127.0.0.1:8082/actuator/health`}</pre>
          </div>
          <div className="cmd-block">
            <div className="cmd-head">
              <span className="dot" aria-hidden="true" />
              验证改动<code>日常门禁</code>
            </div>
            <pre>{`# TS 后端
Set-Location backend/ts-app
npx tsc -p tsconfig.json --noEmit
npx vitest run

# Python ML
Set-Location ../../ml
python -m compileall -q scripts serving tests
python -m pytest -p no:cacheprovider tests -q`}</pre>
          </div>
          <div className="cmd-block">
            <div className="cmd-head">
              <span className="dot" aria-hidden="true" />
              重建本文档站<code>docs/site</code>
            </div>
            <pre>{`# 安装依赖（TypeScript 7）
Set-Location docs/site
npm install

# 重新生成静态站点（含数据管线 prebuild）
npm run build`}</pre>
          </div>
        </div>
        <div className="rule-box">
          <h3>不要现在做</h3>
          <ul>
            <li>分布式训练框架、Flink、Feast、Triton、KServe、Kubernetes；</li>
            <li>专用向量数据库 Milvus / Pinecone；</li>
            <li>为尚未存在的客户端重写 Go / Rust SDK；</li>
            <li>广告系统、复杂多臂赌博机和千万用户容量架构；</li>
            <li>继续增加模型，却没有真实曝光、PIT 样本和发布门禁。</li>
          </ul>
        </div>
      </section>
    </main>
  );
}
