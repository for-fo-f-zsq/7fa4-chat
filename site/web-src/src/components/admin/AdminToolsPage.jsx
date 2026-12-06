import ToolsAdminTab from '../ToolsAdminTab';
import { PageHeader } from './AdminUI';

export default function AdminToolsPage({ user, notify, onAuthError }) {
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Tools Store"
        title="工具审核"
        description="审核开发者提交的工具版本：通过或拒绝待审队列，下架/恢复已上架工具，删除违规条目，并查看工具商店审计日志。"
      />
      <ToolsAdminTab onAuthError={onAuthError} notify={notify} viewer={user} />
    </div>
  );
}
