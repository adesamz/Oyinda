import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { dateTime, humanize, roleLabel } from '../../lib/format';
import { Empty, ErrorAlert, Loading, PageHeader, Panel, Status } from '../../components/ui';

type WorkTask = {
  id: string; facilityId: string; facilityRef: string; customerName: string;
  productName: string; amountText: string | null; stageName: string; taskType: string;
  role: string; assignedTo: string | null; claimedBy: string | null;
  createdAt: string; completedAt?: string; outcome?: string;
  sla: { state: 'NONE' | 'ON_TRACK' | 'WARNING' | 'BREACHED'; dueAt?: string; remainingMs?: number; escalationLevel?: number };
};

const rank: Record<WorkTask['sla']['state'], number> = { BREACHED: 0, WARNING: 1, ON_TRACK: 2, NONE: 3 };
function urgency(a: WorkTask, b: WorkTask) {
  return rank[a.sla.state] - rank[b.sla.state] ||
    (a.sla.remainingMs ?? Number.MAX_SAFE_INTEGER) - (b.sla.remainingMs ?? Number.MAX_SAFE_INTEGER) ||
    new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
}

function TaskTable({ tasks, empty }: { tasks: WorkTask[]; empty: string }) {
  if (!tasks.length) return <Empty title={empty}>New work appears here automatically when a task is assigned, claimed, or reaches a role you hold.</Empty>;
  return <div className="table-wrap"><table className="data">
    <thead><tr><th>Facility / customer</th><th>Action required</th><th>Amount</th><th>Priority / SLA</th><th>Opened</th><th></th></tr></thead>
    <tbody>{tasks.map((t) => <tr key={t.id}>
      <td><Link className="primary-cell mono" to={`/work/facilities/${t.facilityId}?task=${t.id}`}>{t.facilityRef}</Link><div className="small">{t.customerName}</div><div className="xs muted">{t.productName}</div></td>
      <td>{t.stageName}<div className="small muted">{humanize(t.taskType)}</div></td>
      <td className="small">{t.amountText ?? '—'}</td>
      <td>{t.sla.state === 'BREACHED' ? <Status value="BREACHED" label="Overdue" /> : t.sla.state === 'WARNING' ? <Status value="WARNING" label="Due soon" /> : t.sla.state === 'ON_TRACK' ? <Status value="ON_TRACK" label="On track" /> : <Status value="OPEN" label="Pending" />}</td>
      <td className="small">{dateTime(t.createdAt)}</td>
      <td><Link className="btn primary sm" to={`/work/facilities/${t.facilityId}/decision?task=${t.id}`}>{t.taskType === 'APPROVAL' ? 'Review & decide' : 'Review & act'}</Link></td>
    </tr>)}</tbody>
  </table></div>;
}

export default function WorkDashboard() {
  const { me, can } = useAuth();
  const allowed = can('task.work');
  // Backend scopes each list to the authenticated user's tasks, role and business unit.
  // These queries never request an all-users task list.
  const mine = useQuery({ queryKey: ['tasks', 'mine'], queryFn: () => api.get<WorkTask[]>('/api/tasks?scope=mine', { passive: true }), enabled: allowed, refetchInterval: 30_000 });
  const queue = useQuery({ queryKey: ['tasks', 'queue'], queryFn: () => api.get<WorkTask[]>('/api/tasks?scope=queue', { passive: true }), enabled: allowed, refetchInterval: 30_000 });
  const complete = useQuery({ queryKey: ['tasks', 'completed'], queryFn: () => api.get<WorkTask[]>('/api/tasks?scope=completed', { passive: true }), enabled: allowed, refetchInterval: 60_000 });

  const assigned = [...(mine.data ?? [])].sort(urgency);
  const available = [...(queue.data ?? [])].sort(urgency);
  const completed = complete.data ?? [];
  const overdue = assigned.filter((t) => t.sla.state === 'BREACHED');
  const dueSoon = assigned.filter((t) => t.sla.state === 'WARNING');
  const name = me?.user?.name ?? 'Staff';
  const roles: string[] = me?.user?.roles ?? [];

  return <div className="stack" style={{ ['--gap' as any]: '20px' }}>
    <PageHeader eyebrow={`Welcome back, ${name.split(' ')[0]}`} title="My work dashboard"
      sub={<>Your pending requests, role-based queue and completed actions · {roles.map(roleLabel).join(' · ') || 'Credit360 staff'}</>}
      actions={<Link className="btn primary" to="/work/tasks?view=mine">View all tasks</Link>} />

    {!allowed ? <Panel title="Your workspace"><p className="muted">Your account does not currently have the task-work permission. Administrative tools are available through the Control Centre.</p><Link to="/admin/users" className="btn sm">Users &amp; access</Link></Panel> : <>
      {mine.error && <ErrorAlert error={mine.error} title="Unable to load assigned tasks" />}
      {queue.error && <ErrorAlert error={queue.error} title="Unable to load the team queue" />}
      {complete.error && <ErrorAlert error={complete.error} title="Unable to load completed tasks" />}

      <div className="grid cols-3">
        <Link to="/work/tasks?view=mine" className="metric metric-button"><div className="label">My pending tasks</div><div className="value">{mine.isLoading ? '…' : assigned.length}</div><div className="sub">Assigned to you or claimed by you</div></Link>
        <Link to="/work/tasks?view=mine&sla=BREACHED" className="metric metric-button"><div className="label">Overdue</div><div className="value">{mine.isLoading ? '…' : overdue.length}</div><div className="sub">{dueSoon.length} approaching SLA</div></Link>
        <Link to="/work/tasks?view=queue" className="metric metric-button"><div className="label">Team queue</div><div className="value">{queue.isLoading ? '…' : available.length}</div><div className="sub">Work available to your role</div></Link>
      </div>

      <Panel title="Pending actions for you" actions={<Link className="btn sm" to="/work/tasks?view=mine">View all</Link>} flush>
        {mine.isLoading ? <Loading /> : mine.error ? null : <TaskTable tasks={assigned.slice(0, 8)} empty="No pending tasks assigned to you" />}
      </Panel>

      <Panel title="Available tasks for your role" actions={<Link className="btn sm" to="/work/tasks?view=queue">Open team queue</Link>} flush>
        {queue.isLoading ? <Loading /> : queue.error ? null : <TaskTable tasks={available.slice(0, 6)} empty="No tasks awaiting your role" />}
      </Panel>

      <Panel title="Recently completed by you" actions={<Link className="btn sm" to="/work/tasks?view=completed">View history</Link>} flush>
        {complete.isLoading ? <Loading /> : complete.error ? null : !completed.length ? <Empty title="No completed tasks yet" /> :
        <div className="table-wrap"><table className="data">
          <thead><tr><th>Facility</th><th>Customer</th><th>Stage</th><th>Outcome</th><th>Completed</th></tr></thead>
          <tbody>{completed.slice(0, 6).map((t) => <tr key={t.id}>
            <td><Link className="primary-cell mono" to={`/work/facilities/${t.facilityId}?task=${t.id}`}>{t.facilityRef}</Link></td>
            <td>{t.customerName}</td><td>{t.stageName}</td>
            <td><Status value={t.outcome === 'APPROVE' ? 'APPROVED' : t.outcome === 'DECLINE' ? 'DECLINED' : 'COMPLETED'} label={humanize(t.outcome ?? 'COMPLETED')} /></td>
            <td className="small">{t.completedAt ? dateTime(t.completedAt) : '—'}</td>
          </tr>)}</tbody>
        </table></div>}
      </Panel>
    </>}
  </div>;
}
