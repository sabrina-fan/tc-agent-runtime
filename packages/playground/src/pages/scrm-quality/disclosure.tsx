import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@mastra/playground-ui/components/Collapsible';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

export function Disclosure({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Collapsible className="min-w-0">
      <CollapsibleTrigger type="button" className="group flex w-full items-center gap-2 py-3 text-left text-subheading">
        <ChevronDown
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-180"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="pb-4 pt-1">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
