import type { RefObject } from "react";
import type { ParsedStatementItem } from "./bill-file-parser";
import type { BillImportSummary } from "./bill-import-workflow";
import type { QuickSyncStatus } from "./quick-sync-state";
import type { RestoreSnapshot } from "./data-center-restore-state";
import type { RestoreSummary } from "./restore-result-state";
import type { AppUpdateInfo } from "./app-update-control";
import type { NativeUpdateInfo } from "./native-update-control";
import { AppUpdateSection } from "./app-update-section";
import { NativeUpdateSection } from "./native-update-section";
import { BillImportSection } from "./bill-import-section";
import { QuickSyncSection } from "./quick-sync-section";

type Currency = "CNY" | "USD" | "JPY" | "EUR";
type ImportedBill = ParsedStatementItem & {
  accountId: number;
  accountName: string;
  importKey: string;
  possibleDuplicate?: boolean;
};
type ImportBatch = {
  id: string;
  sourceLabel: string;
  importedCount: number;
  status: "importing" | "completed" | "failed" | "undoing" | "undone";
  undoStartedAt: string | null;
  undoResumable: boolean | number;
  createdAt: string;
  completedAt: string | null;
  undoneAt: string | null;
};
type AccountOption = { id: number; name: string; type: "资产" | "负债"; currency: Currency; icon: string; isActive: boolean };

type RestoreModel = {
  summary: RestoreSummary | null;
  snapshots: RestoreSnapshot[];
  onDismiss: () => void;
  onRestoreFile: (file: File | undefined) => void | Promise<unknown>;
  onRestoreSnapshot: (snapshot: RestoreSnapshot) => void | Promise<unknown>;
};
type PrivacyLockModel = {
  enabled: boolean;
  pending: boolean;
  onSubmit: (formData: FormData) => void | Promise<void>;
};
type BillImportModel = {
  status: string;
  error: string;
  items: ImportedBill[];
  summary: BillImportSummary | null;
  batches: ImportBatch[];
  manualAccountKeys: string[];
  accountActionKey: string;
  accounts: AccountOption[];
  formatCurrency: (amount: number, currency: Currency) => string;
  onClean: () => void | Promise<unknown>;
  onParseFiles: (files: FileList | File[] | null | undefined) => void | Promise<unknown>;
  onUndoBatch: (batch: ImportBatch) => void | Promise<unknown>;
  onConfirm: () => void | Promise<unknown>;
  onCreateAccountAndImport: (accountKey: string) => void | Promise<unknown>;
  onUseManualAccount: (accountKey: string) => void;
  onAssignAccount: (accountKey: string, accountId: number) => void;
  onRemoveItem: (index: number) => void;
};
type QuickSyncModel = {
  accessUrl: string;
  ledgerId: number;
  status: QuickSyncStatus | null;
  token: string;
  message: string;
  label: string;
  expiryDays: number;
  formatTimestamp: (value: string) => string;
  onLabelChange: (value: string) => void;
  onExpiryChange: (value: number) => void;
  onCopyToken: () => void | Promise<unknown>;
  onCopyAddress: () => void | Promise<unknown>;
  onTest: () => void | Promise<unknown>;
  onCopyAndroidConfig: () => void | Promise<unknown>;
  onCreateAndCopyAndroidConfig: () => void | Promise<unknown>;
  onCopyExample: () => void | Promise<unknown>;
  onCopyTemplate: (kind: "shortcut" | "notification") => void | Promise<unknown>;
  onCreate: () => void;
  onRevoke: () => void | Promise<unknown>;
};

export function DataCenterDialog({
  open,
  dialogRef,
  pending,
  onClose,
  restore,
  privacyLock,
  update,
  nativeUpdate,
  billImport,
  formatTimestamp,
  quickSync,
}: {
  open: boolean;
  dialogRef: RefObject<HTMLDialogElement | null>;
  pending: boolean;
  onClose: () => void;
  restore: RestoreModel;
  privacyLock: PrivacyLockModel;
  update: {
    info: AppUpdateInfo | null;
    checking: boolean;
    applying: boolean;
    error: string;
    onCheck: () => void | Promise<unknown>;
    onApply: () => void | Promise<unknown>;
  };
  nativeUpdate: {
    info: NativeUpdateInfo | null;
    checking: boolean;
    error: string;
    onCheck: () => void | Promise<unknown>;
  };
  billImport: BillImportModel;
  formatTimestamp: (value: string) => string;
  quickSync: QuickSyncModel;
}) {
  if (!open) return null;
  return (
    <dialog className="expense-dialog data-dialog" ref={dialogRef} onCancel={onClose}>
      <div className="expense-form">
        <button type="button" className="close-button" onClick={onClose}>×</button>
        <p className="eyebrow">DATA VAULT</p>
        <h2>💾 数据中心</h2>
        <p className="form-subtitle">你的账本属于你。随时导出、备份和迁移。</p>
        <div className="data-actions">
          <a href="/api/data/export?format=csv">📊 导出为 Excel (CSV)<small>历史收支、分类与账户流水</small></a>
          <a href="/api/data/export?format=json">🔒 备份全量数据 (JSON)<small>账户、账单、预算与自动扣款</small></a>
          <label>
            📂 恢复 JSON 备份<small>将覆盖当前数据库，请谨慎操作</small>
            <input type="file" accept="application/json,.json" onChange={(event) => void restore.onRestoreFile(event.target.files?.[0])} />
          </label>
        </div>
        {restore.summary && (
          <div className="restore-result" role="status" aria-live="polite">
            <div>
              <strong>最近一次恢复已完成</strong>
              <span>
                已恢复 {restore.summary.totalRecords} 条数据
                {restore.summary.skippedRecords > 0 ? `，跳过 ${restore.summary.skippedRecords} 条` : ""}
                {restore.summary.errorCount > 0 ? `，${restore.summary.errorCount} 条异常` : ""}
              </span>
            </div>
            <button type="button" onClick={restore.onDismiss}>知道了</button>
          </div>
        )}
        {restore.snapshots.length > 0 && (
          <section className="restore-snapshot-list">
            <h3>恢复前快照</h3>
            <p className="form-subtitle">每次覆盖恢复前自动保留，最多保留最近 3 份。</p>
            {restore.snapshots.map((snapshot) => (
              <div className="restore-snapshot-row" key={snapshot.id}>
                <span>{new Date(snapshot.createdAt).toLocaleString("zh-CN")} · {(snapshot.totalBytes / 1024).toFixed(0)} KB</span>
                <button type="button" onClick={() => void restore.onRestoreSnapshot(snapshot)} disabled={pending}>回滚到此版本</button>
              </div>
            ))}
          </section>
        )}
        <form action={privacyLock.onSubmit} className="privacy-setting">
          <label><input type="checkbox" name="enabled" defaultChecked={privacyLock.enabled} /><span>开启屏幕隐私锁</span></label>
          <input name="pin" type="password" inputMode="numeric" maxLength={4} pattern="\d{4}" placeholder="设置4位数字 PIN（仅防窥屏）" />
          <button disabled={pending || privacyLock.pending}>保存隐私设置</button>
        </form>
        <NativeUpdateSection
          info={nativeUpdate.info}
          checking={nativeUpdate.checking}
          error={nativeUpdate.error}
          onCheck={nativeUpdate.onCheck}
        />
        <AppUpdateSection
          info={update.info}
          checking={update.checking}
          applying={update.applying}
          error={update.error}
          onCheck={update.onCheck}
          onApply={update.onApply}
        />
        <BillImportSection
          pending={pending}
          status={billImport.status}
          error={billImport.error}
          items={billImport.items}
          summary={billImport.summary}
          batches={billImport.batches}
          manualAccountKeys={billImport.manualAccountKeys}
          accountActionKey={billImport.accountActionKey}
          accounts={billImport.accounts}
          formatCurrency={billImport.formatCurrency}
          formatTimestamp={formatTimestamp}
          onClean={billImport.onClean}
          onParseFiles={billImport.onParseFiles}
          onUndoBatch={billImport.onUndoBatch}
          onConfirm={billImport.onConfirm}
          onCreateAccountAndImport={billImport.onCreateAccountAndImport}
          onUseManualAccount={billImport.onUseManualAccount}
          onAssignAccount={billImport.onAssignAccount}
          onRemoveItem={billImport.onRemoveItem}
        />
        <QuickSyncSection
          accessUrl={quickSync.accessUrl}
          ledgerId={quickSync.ledgerId}
          status={quickSync.status}
          token={quickSync.token}
          message={quickSync.message}
          label={quickSync.label}
          expiryDays={quickSync.expiryDays}
          pending={pending}
          formatTimestamp={quickSync.formatTimestamp}
          onLabelChange={quickSync.onLabelChange}
          onExpiryChange={quickSync.onExpiryChange}
          onCopyToken={quickSync.onCopyToken}
          onCopyAddress={quickSync.onCopyAddress}
          onTest={quickSync.onTest}
          onCopyAndroidConfig={quickSync.onCopyAndroidConfig}
          onCreateAndCopyAndroidConfig={quickSync.onCreateAndCopyAndroidConfig}
          onCopyExample={quickSync.onCopyExample}
          onCopyTemplate={quickSync.onCopyTemplate}
          onCreate={quickSync.onCreate}
          onRevoke={quickSync.onRevoke}
        />
      </div>
    </dialog>
  );
}
