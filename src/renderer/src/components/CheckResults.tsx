import { memo, useMemo, useState, type JSX } from "react";
import clsx from "clsx";
import { Bike, ChevronLeft, ChevronRight, Copy, LoaderCircle, Maximize2, Tag } from "lucide-react";
import type { IntelligenceCheckRequest, IntelligenceCheckResult } from "@shared/intelligenceCheck";
import type { RemoteAccountView } from "@shared/remoteSync";
import type { DegradedTags } from "@renderer/hooks/useDegradedTags";
import { getSvgPreview } from "@renderer/lib/svgPreview";

interface Review {
  request: IntelligenceCheckRequest;
  result: IntelligenceCheckResult;
  seconds: string;
}

export type Outcome = Review | { error: string };
export type RunState = "idle" | "running" | "stopping";

export interface CheckBatch {
  accounts: RemoteAccountView[];
  inFlight: ReadonlySet<number>;
  outcomes: ReadonlyMap<number, Outcome>;
  failed: number;
}

interface ResultsProps {
  batch: CheckBatch | null;
  index: number | null;
  runState: RunState;
  tags: DegradedTags;
  onChange: (index: number | null) => void;
  onCopyText: (text: string, label: string) => void;
}

const STATUS_LABELS = {
  failed: "失败", partial: "部分返回", returned: "已返回", stopping: "正在取消",
  running: "检测中", pending: "等待中", cancelled: "已取消",
};
type CardStatus = keyof typeof STATUS_LABELS;

function cardStatus(outcome: Outcome | undefined, generating: boolean, runState: RunState): CardStatus {
  if (outcome) {
    if ("error" in outcome) return "failed";
    return outcome.result.incomplete ? "partial" : "returned";
  }
  if (generating) return runState === "stopping" ? "stopping" : "running";
  return runState === "running" ? "pending" : "cancelled";
}

function ReviewContent({ review, compact, onCopyText }: {
  review: Review;
  compact: boolean;
  onCopyText: ResultsProps["onCopyText"];
}): JSX.Element {
  const { request, result } = review;
  const preview = useMemo(() => getSvgPreview(result.text), [result.text]);
  const [source, setSource] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const showSource = (!compact && source) || !preview.src || imageFailed;
  const changed = (result.model && result.model !== request.model) ||
    (result.reasoning_effort && result.reasoning_effort !== request.reasoning_effort);
  return (
    <div className={clsx("stack-sm", compact ? "check-tile-body" : "panel-card-body")}>
      {!compact && (
        <div className="check-picker-bar">
          <div className="segmented" role="group" aria-label="结果视图">
            <button type="button" className={clsx("segmented-btn", !showSource && "is-active")} aria-pressed={!showSource}
              disabled={!preview.src || imageFailed} onClick={() => setSource(false)}>动画预览</button>
            <button type="button" className={clsx("segmented-btn", showSource && "is-active")} aria-pressed={showSource}
              onClick={() => setSource(true)}>模型原文</button>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCopyText(result.text, "模型原文")}>
            <Copy size={13} />复制原文
          </button>
        </div>
      )}
      {showSource ? (
        <pre className="check-source" tabIndex={0}>{result.text}</pre>
      ) : (
        <img className="check-canvas" src={preview.src} loading={compact ? "lazy" : "eager"}
          alt={`账号 #${request.account_id} 生成的鹈鹕骑自行车 SVG 动画`} onError={() => setImageFailed(true)} />
      )}
      <div className="check-meta mono">
        <span>{request.model} · {request.reasoning_effort}</span><span>{review.seconds} 秒</span>
      </div>
      {changed && <div className="inline-msg warn">接口报告：{result.model || "未报告模型"} · {result.reasoning_effort || "未报告思考程度"}</div>}
      {result.incomplete && <div className="inline-msg warn">模型未完成生成，仅返回了部分内容。</div>}
      {(imageFailed || preview.notice) && <div className="inline-msg warn" role="status">
        {imageFailed ? "浏览器无法显示该 SVG，已切换到模型原文。" : preview.notice}
      </div>}
    </div>
  );
}

interface CardProps {
  account: RemoteAccountView;
  index: number;
  compact: boolean;
  outcome: Outcome | undefined;
  status: CardStatus;
  marked: boolean;
  onToggle: DegradedTags["toggle"];
  onChange: ResultsProps["onChange"];
  onCopyText: ResultsProps["onCopyText"];
}

const ResultCard = memo(function ResultCard({
  account, index, compact, outcome, status, marked, onToggle, onChange, onCopyText,
}: CardProps): JSX.Element {
  const { id, email, name } = account;
  const identity = `#${id} ${email || name || "未命名"}`;
  const tag = (
    <button type="button" className="btn btn-xs check-tag" aria-pressed={marked}
      aria-label={marked ? `移除账号 #${id} 的降智标签` : `标记账号 #${id} 为降智`}
      title={marked ? "点击移除本机降智标签" : "手动标记为降智，仅保存在本机"} onClick={() => onToggle(id)}>
      <Tag size={12} />{marked ? "已标降智" : "标记降智"}
    </button>
  );
  return (
    <section className={clsx("panel-card check-review", compact && "check-tile", marked && "is-marked")}
      aria-label={`账号 ${identity} 的检测结果`}>
      <div className="panel-card-head">
        <strong className="check-result-account" title={identity}>{identity}</strong>
        {compact ? <span className={clsx("inline-msg", status === "failed" && "err")}>{STATUS_LABELS[status]}</span> : tag}
      </div>
      {outcome && "result" in outcome ? (
        <ReviewContent review={outcome} compact={compact} onCopyText={onCopyText} />
      ) : outcome ? (
        <div className="check-empty" role="alert">
          <strong>账号 #{id} 检测失败</strong>
          <span className="inline-msg err">{outcome.error}</span>
        </div>
      ) : (
        <div className="check-empty">
          {status === "running" && <LoaderCircle className="spin-icon" size={26} />}
          <strong>{status === "running" ? "正在生成动画…" : status === "cancelled" ? "已取消检测" : STATUS_LABELS[status]}</strong>
        </div>
      )}
      {compact && <div className="check-tile-actions">
        {tag}
        <button type="button" className="btn btn-ghost btn-xs" aria-label={`查看账号 #${id} 详情`} onClick={() => onChange(index)}>
          <Maximize2 size={12} />查看详情
        </button>
      </div>}
    </section>
  );
});

export function CheckResults({ batch, index, runState, tags, onChange, onCopyText }: ResultsProps): JSX.Element {
  if (!batch) {
    return (
      <section className="panel-card check-review" aria-label="检测结果">
        <div className="panel-card-head"><h2 className="panel-card-title">检测结果</h2></div>
        <div className="check-empty">
          <Bike size={38} strokeWidth={1.5} />
          <strong>鹈鹕骑自行车</strong>
          <span className="hint-text">批量结果将并排展示。可逐个查看原文，手动标记降智账号。</span>
        </div>
      </section>
    );
  }
  const { accounts, inFlight, outcomes, failed } = batch;
  const compare = accounts.length > 1 && index === null;
  const done = outcomes.size;
  const status = runState === "running" ? `检测中 ${inFlight.size} · 等待 ${accounts.length - done - inFlight.size}`
    : runState === "stopping" ? "正在取消" : done < accounts.length ? "已取消" : "检测结束";
  function card(account: RemoteAccountView, i: number) {
    const outcome = outcomes.get(account.id);
    return <ResultCard key={account.id} account={account} index={i} compact={compare} outcome={outcome}
      status={cardStatus(outcome, inFlight.has(account.id), runState)} marked={tags.ids.has(account.id)}
      onToggle={tags.toggle} onChange={onChange} onCopyText={onCopyText} />;
  }
  return (
    <>
      {accounts.length > 1 && (
        <section className="panel-card check-progress" aria-label="批量检测进度">
          <div className="check-picker-bar">
            <div className="check-counts" role="status">
              <strong>已完成 {done} / {accounts.length}</strong>
              <span className="hint-text">{status}</span>
              {failed > 0 && <span className="inline-msg err">失败 {failed}</span>}
            </div>
            <div className="segmented" role="group" aria-label="批量结果视图">
              <button type="button" className={clsx("segmented-btn", compare && "is-active")} aria-pressed={compare}
                onClick={() => onChange(null)}>并排对比</button>
              <button type="button" className={clsx("segmented-btn", !compare && "is-active")} aria-pressed={!compare}
                onClick={() => onChange(index ?? 0)}>逐个查看</button>
            </div>
          </div>
          <progress max={accounts.length} value={done} aria-label="已完成检测" />
          {index !== null && <div className="input-row">
            <button type="button" className="btn btn-secondary btn-icon" aria-label="上一个账号" disabled={index === 0}
              onClick={() => onChange(index - 1)}><ChevronLeft size={15} /></button>
            <select className="select" aria-label="查看账号结果" value={index} onChange={(e) => onChange(Number(e.target.value))}>
              {accounts.map((account, i) => (
                <option key={account.id} value={i}>
                  {STATUS_LABELS[cardStatus(outcomes.get(account.id), inFlight.has(account.id), runState)]} · #{account.id} {account.email || account.name}
                  {tags.ids.has(account.id) ? " · 降智" : ""}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-secondary btn-icon" aria-label="下一个账号" disabled={index === accounts.length - 1}
              onClick={() => onChange(index + 1)}><ChevronRight size={15} /></button>
          </div>}
        </section>
      )}
      {compare ? (
        <div className="check-comparison" role="group" aria-label="并排对比检测结果">{accounts.map(card)}</div>
      ) : card(accounts[index ?? 0], index ?? 0)}
    </>
  );
}
