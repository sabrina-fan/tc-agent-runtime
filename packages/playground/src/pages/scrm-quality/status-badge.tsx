import { Badge } from '@mastra/playground-ui/components/Badge';
import { active, states } from './display';

export function StatusBadge({ status }: { status: string }) {
  return (
    <Badge
      variant={
        active(status) ? 'info' : status === 'completed' ? 'success' : status === 'failed' ? 'destructive' : 'warning'
      }
      emphasis="subtle"
      indicator={active(status) ? 'pulse' : 'dot'}
    >
      {states[status] ?? status}
    </Badge>
  );
}
