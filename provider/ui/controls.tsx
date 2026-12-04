import React, { useEffect, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import * as Select from '@radix-ui/react-select';

function PortalSelect({ field }: { field: HTMLSelectElement }) {
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    const observer = new MutationObserver(refresh);
    observer.observe(field, {childList: true, subtree: true, attributes: true});
    field.addEventListener('change', refresh);
    return () => { observer.disconnect(); field.removeEventListener('change', refresh); };
  }, [field]);
  // Prefix values so a blank option (e.g. the admin's "all" filter) stays selectable.
  const options = Array.from(field.options);
  return <Select.Root value={'option:' + field.value} disabled={field.disabled || !options.length}
    onOpenChange={open => { if (open) field.dispatchEvent(new Event('wallet-discovery')); }}
    onValueChange={value => {
      field.value = value.slice(7);
      field.dispatchEvent(new Event('change', {bubbles:true}));
    }}>
    <Select.Trigger className="portal-select" id={field.id + '-trigger'} aria-label={field.getAttribute('aria-label') || field.labels?.[0]?.textContent || field.dataset.label}>
      <Select.Value/><Select.Icon className="chevron" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg></Select.Icon>
    </Select.Trigger>
    <Select.Portal><Select.Content className="portal-menu" position="popper" sideOffset={6} collisionPadding={12}>
      <Select.Viewport>{options.map(opt => <Select.Item className="portal-option" key={opt.value} value={'option:' + opt.value} disabled={opt.disabled}>
        <Select.ItemText>{opt.label}</Select.ItemText><Select.ItemIndicator aria-hidden="true">✓</Select.ItemIndicator>
      </Select.Item>)}</Select.Viewport>
    </Select.Content></Select.Portal>
  </Select.Root>;
}

for (const field of document.querySelectorAll<HTMLSelectElement>('select[id]')) {
  const mount = document.createElement('div');
  mount.className = 'select-mount';
  field.after(mount);
  const label = field.labels?.[0];
  if (label) { field.dataset.label = label.textContent || ''; label.htmlFor = field.id + '-trigger'; }
  field.hidden = true;
  createRoot(mount).render(<PortalSelect field={field}/>);
}
