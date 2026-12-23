import { useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import { ListChecks, X } from "lucide-react";
import type { RemoteAccountView } from "@shared/remoteSync";
import type { DegradedTags } from "@renderer/hooks/useDegradedTags";
import { HEALTH_FILTERS } from "@renderer/lib/remoteSync";

interface SelectionProps {
  accounts: RemoteAccountView[];
  available: ReadonlyMap<number, RemoteAccountView>;
  selected: RemoteAccountView[];
  tags: DegradedTags;
  onChange: (ids: ReadonlySet<number>) => void;
}

interface PickerProps extends SelectionProps {
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const tones = { healthy: "success", error: "danger", paused: "warning", limited: "warning" };

const MISSING_IDENTITY = "缺少账号身份，请重新同步";

function SelectionDialog({ accounts, available, selected, tags, onChange, onClose }: SelectionProps & {
  onClose: () => void;
}): JSX.Element {
  const [draft, setDraft] = useState(() => new Set(selected.map((item) => item.id)));
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [status, setStatus] = useState("all");
  const [plan, setPlan] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [onlyDegraded, setOnlyDegraded] = useState(false);
  const selectAll = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (typeof panel.showModal === "function") {
      panel.showModal();
      search.current?.focus();
      return () => panel.close();
    }

    // DOM implementations without modal dialogs don't make the background inert.
    panel.open = true;
    search.current?.focus();
    function guard(event: Event) {
      if (panel.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "focusin") search.current?.focus();
    }
    document.addEventListener("focusin", guard, true);
    document.addEventListener("click", guard, true);
    return () => {
      document.removeEventListener("focusin", guard, true);
      document.removeEventListener("click", guard, true);
      panel.open = false;
    };
  }, []);

  // Clearing the draft or replacing the catalog can disable/remove the focused control.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!dialog.current?.contains(focused) || focused?.matches(":disabled")) search.current?.focus();
  });

  const { groups, ungrouped, plans, rows } = useMemo(() => {
    const groups = new Map<number, { label: string; count: number }>();
    const plans = new Set<string>();
    let ungrouped = 0;
    const rows = accounts.map((account) => {
      const groupLabel = account.groupMemberships?.map((item) => item.label).join(" · ") || "未分组";
      if (!available.has(account.id)) {
        return { account, groupLabel, reason: account.checkUnavailableReason || MISSING_IDENTITY };
      }
      if (account.planType) plans.add(account.planType);
      if (!account.groupMemberships?.length) ungrouped++;
      for (const { id, label } of account.groupMemberships ?? []) {
        const existing = groups.get(id);
        if (existing) existing.count++;
        else groups.set(id, { label, count: 1 });
      }
      return { account, groupLabel, reason: "" };
    });
    return { groups: [...groups], ungrouped, plans: [...plans], rows };
  }, [accounts, available]);

  useLayoutEffect(() => {
    setDraft((current) => {
      let next: Set<number> | undefined;
      for (const id of current) {
        if (available.has(id)) continue;
        next ??= new Set(current);
        next.delete(id);
      }
      return next ?? current;
    });
    setGroup((value) => {
      if (value === "ungrouped") return ungrouped ? value : "";
      return groups.some(([id]) => String(id) === value) ? value : "";
    });
    setPlan((value) => plans.includes(value) ? value : "");
  }, [available, groups, ungrouped, plans]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(({ account, groupLabel }) => {
      if (onlyDegraded && !tags.ids.has(account.id)) return false;
      if (status !== "all" && account.healthCategory !== status) return false;
      if (plan && account.planType !== plan) return false;
      if (group === "ungrouped" && account.groupMemberships?.length) return false;
      if (group && group !== "ungrouped" && !account.groupMemberships?.some((item) => item.id === Number(group))) return false;
      return !q || [account.email, account.name, `#${account.id}`, groupLabel].join(" ").toLowerCase().includes(q);
    });
  }, [rows, group, status, plan, query, onlyDegraded, tags.ids]);
  const visible = onlySelected ? filtered.filter(({ account }) => draft.has(account.id)) : filtered;
  const choices = available.size === accounts.length ? visible : visible.filter(({ reason }) => !reason);
  const allChecked = choices.length > 0 && choices.every(({ account }) => draft.has(account.id));
  const partial = !allChecked && choices.some(({ account }) => draft.has(account.id));
  useLayoutEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = partial;
  }, [partial]);

  function toggle(targets: typeof rows, checked: boolean) {
    const next = new Set(draft);
    for (const { account } of targets) {
      if (checked) next.add(account.id);
      else next.delete(account.id);
    }
    setDraft(next);
  }

  return (
    <dialog ref={dialog} className="modal-panel is-wide check-picker-dialog" aria-modal="true" aria-labelledby="check-picker-title"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (event.key === "Tab" && event.target === (event.shiftKey ? closeButton.current : confirmButton.current)) {
          event.preventDefault();
          (event.shiftKey ? confirmButton : closeButton).current?.focus();
        }
      }}>
        <div className="modal-head">
          <h3 className="modal-title" id="check-picker-title">批量选择检测账号</h3>
          <button ref={closeButton} type="button" className="btn btn-ghost btn-icon" aria-label="关闭弹窗" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="modal-body">
          <div className="check-picker-filters">
            <input ref={search} type="search" className="input" aria-label="搜索检测账号" placeholder="邮箱 / 名称 / 分组 / #ID"
              value={query} onChange={(e) => setQuery(e.target.value)} />
            <select className="select" aria-label="分组" value={group} onChange={(e) => setGroup(e.target.value)}>
              <option value="">全部分组</option>
              {groups.map(([id, item]) => <option key={id} value={id}>{item.label} ({item.count})</option>)}
              {ungrouped > 0 && <option value="ungrouped">未分组 ({ungrouped})</option>}
            </select>
            <select className="select" aria-label="账号状态" value={status} onChange={(e) => setStatus(e.target.value)}>
              {HEALTH_FILTERS.map(({ key, label }) => <option key={key} value={key}>{key === "all" ? "全部状态" : label}</option>)}
            </select>
            {plans.length > 0 && (
              <select className="select" aria-label="套餐" value={plan} onChange={(e) => setPlan(e.target.value)}>
                <option value="">全部套餐</option>
                {plans.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            )}
          </div>
          <div className="check-picker-bar">
            <label className="check-row">
              <input ref={selectAll} type="checkbox" className="checkbox-input" checked={allChecked} disabled={!choices.length}
                onChange={(e) => toggle(choices, e.target.checked)} />
              全选筛选结果 ({choices.length})
            </label>
            <div className="actions-row">
              <label className="check-row">
                <input type="checkbox" className="checkbox-input" checked={onlyDegraded} onChange={(e) => setOnlyDegraded(e.target.checked)} />
                仅看降智
              </label>
              <label className="check-row">
                <input type="checkbox" className="checkbox-input" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} />
                仅看已选
              </label>
            </div>
          </div>
          <div className="check-picker-list" role="group" aria-label="可选账号">
            {visible.length === 0 && <div className="empty-state">没有匹配的账号</div>}
            {visible.map((row) => {
              const { account, groupLabel, reason } = row;
              const { id, email, name, healthCategory, planType } = account;
              return (
                <label key={id} className="check-picker-row">
                  <input type="checkbox" className="checkbox-input" checked={draft.has(id)} disabled={!!reason}
                    aria-describedby={reason ? `check-unavailable-${id}` : undefined}
                    aria-label={`选择账号 #${id} ${email || name || ""}`} onChange={(e) => toggle([row], e.target.checked)} />
                  <span className="mono">#{id}</span>
                  <span className="check-picker-name">
                    <span>{email || name || "未命名"}</span>
                    {email && name && email !== name && <span className="hint-text">{name}</span>}
                    {reason && <span className="inline-msg warn" id={`check-unavailable-${id}`}>{reason}</span>}
                  </span>
                  <span className="hint-text">{groupLabel}</span>
                  {tags.ids.has(id) && <span className="pill pill-warning" title="本机手动标签">降智</span>}
                  {planType && <span className="meta-chip">{planType}</span>}
                  {healthCategory && <span className={`pill pill-${tones[healthCategory]}`}>
                    {HEALTH_FILTERS.find((item) => item.key === healthCategory)?.label}
                  </span>}
                </label>
              );
            })}
          </div>
          <span className="hint-text">切换分组或筛选条件会保留勾选，属于多个分组的账号只检测一次。</span>
        </div>
        <div className="modal-footer">
          <span className="check-picker-count">已选 {draft.size} / {available.size} 个账号</span>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!draft.size} onClick={() => setDraft(new Set())}>清空已选</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>取消</button>
          <button ref={confirmButton} type="button" className="btn btn-primary btn-sm" onClick={() => { onChange(draft); onClose(); }}>确认选择</button>
        </div>
    </dialog>
  );
}

export function CheckAccountPicker({ accounts, available, selected, tags, disabled, open, onOpenChange, onChange }: PickerProps): JSX.Element {
  const multiple = selected.length > 1;
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return (
    <div className="field">
      <div className="check-picker-bar">
        <span className="field-label">账号</span>
        {!multiple && selected[0] && tags.ids.has(selected[0].id) && (
          <button type="button" className="btn btn-xs check-tag" aria-pressed="true" aria-label="移除所选账号的降智标签"
            title="移除所选账号的降智标签" onClick={() => tags.toggle(selected[0].id)}>降智 <X size={12} /></button>
        )}
        {multiple ? (
          <button type="button" className="btn btn-ghost btn-xs" disabled={disabled} onClick={() => onChange(new Set())}>清空已选</button>
        ) : (
          <button ref={trigger} type="button" className="btn btn-ghost btn-xs" disabled={disabled} onClick={() => onOpenChange(true)}>
            <ListChecks size={14} />批量选择
          </button>
        )}
      </div>
      {multiple ? (
        <button ref={trigger} type="button" className="btn btn-secondary" disabled={disabled} onClick={() => onOpenChange(true)}>
          <ListChecks size={14} />已选 {selected.length} 个账号 · 修改选择
        </button>
      ) : (
        <select className="select" aria-label="账号" value={selected[0]?.id ?? ""} disabled={disabled}
          onChange={(e) => onChange(new Set(e.target.value ? [Number(e.target.value)] : []))}>
          <option value="">选择中转站账号</option>
          {accounts.map((item) => {
            const unavailable = !available.has(item.id);
            return (
              <option key={item.id} value={item.id} disabled={unavailable}>
                #{item.id} {item.email || item.name}{item.email && item.name && item.name !== item.email ? ` · ${item.name}` : ""}
                {tags.ids.has(item.id) ? " · 降智" : ""}{unavailable ? ` · ${item.checkUnavailableReason || MISSING_IDENTITY}` : ""}
              </option>
            );
          })}
        </select>
      )}
      {open && <SelectionDialog accounts={accounts} available={available} selected={selected} tags={tags}
        onChange={onChange} onClose={() => onOpenChange(false)} />}
    </div>
  );
}
