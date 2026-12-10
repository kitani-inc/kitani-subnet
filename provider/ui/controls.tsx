import sumsub from '@sumsub/websdk';
import qrcode from 'qrcode-generator';
import React, { useEffect, useReducer, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import * as Select from '@radix-ui/react-select';

// Shared portal controls. Each native <select id> stays in the page as the source of truth
// (page scripts read and write it); this renders the dashboard-style Radix menu in its place.
const icon = (d: string, size = 14) => <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d={d} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>;
const DOWN = 'm4 6 4 4 4-4', UP = 'm4 10 4-4 4 4', CHECK = 'm3.5 8.5 3 3 6-6.5';

function PortalSelect({ field }: { field: HTMLSelectElement }) {
  const [, refresh] = useReducer(n => n + 1, 0);
  const pointerDismissed = useRef(false);
  useEffect(() => {
    const observer = new MutationObserver(refresh);
    observer.observe(field, { childList: true, subtree: true, attributes: true });
    field.addEventListener('change', refresh);
    return () => { observer.disconnect(); field.removeEventListener('change', refresh); };
  }, [field]);
  // Prefix values so a blank option (e.g. the admin's "all" filter) stays selectable.
  const options = Array.from(field.options);
  return <Select.Root value={'option:' + field.value} disabled={field.disabled || !options.length}
    onOpenChange={open => { if (open) field.dispatchEvent(new Event('wallet-discovery')); }}
    onValueChange={value => {
      field.value = value.slice(7);
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }}>
    <Select.Trigger className="portal-select" id={field.id + '-trigger'} aria-label={field.getAttribute('aria-label') || undefined}>
      <Select.Value/><Select.Icon className="chevron">{icon(DOWN)}</Select.Icon>
    </Select.Trigger>
    <Select.Portal><Select.Content className="portal-menu" position="popper" sideOffset={6} collisionPadding={12}
      onPointerDownOutside={() => { pointerDismissed.current = true; }}
      onCloseAutoFocus={event => {
        // Clicking elsewhere must not put focus (and its ring) back on the trigger.
        // Keyboard dismissal still restores the trigger for continued navigation.
        if (pointerDismissed.current) event.preventDefault();
        pointerDismissed.current = false;
      }}>
      <Select.ScrollUpButton className="portal-menu-scroll">{icon(UP)}</Select.ScrollUpButton>
      <Select.Viewport className="portal-menu-viewport">{options.map(opt =>
        <Select.Item className="portal-option" key={opt.value} value={'option:' + opt.value} disabled={opt.disabled}>
          <Select.ItemText>{opt.label}</Select.ItemText>
          <span className="portal-option-check"><Select.ItemIndicator>{icon(CHECK, 13)}</Select.ItemIndicator></span>
        </Select.Item>)}</Select.Viewport>
      <Select.ScrollDownButton className="portal-menu-scroll">{icon(DOWN)}</Select.ScrollDownButton>
    </Select.Content></Select.Portal>
  </Select.Root>;
}

for (const field of document.querySelectorAll<HTMLSelectElement>('select[id]')) {
  const mount = document.createElement('div');
  mount.className = ('select-mount ' + field.className).trim();
  field.after(mount);
  // The label now names the visible trigger, which is a labelable button.
  for (const label of Array.from(field.labels ?? [])) label.htmlFor = field.id + '-trigger';
  field.hidden = true;
  createRoot(mount).render(<PortalSelect field={field}/>);
}

Object.assign(window, {
  kitaniHandoffQr(token: string, ref: string) {
    const qr = qrcode(0, 'M');
    qr.addData('https://provider.kitani.ai/kyc/pair?ref=' + encodeURIComponent(ref) + '#' + encodeURIComponent(token));
    qr.make();
    return qr.createDataURL(5, 20);
  },
  launchKitaniVerification(container: HTMLElement, token: string, renew: () => Promise<string>, onError: () => void) {
    if (location.origin !== 'https://provider.kitani.ai' || window.top !== window.self) {
      throw Error('Open verification directly on provider.kitani.ai.');
    }
    const sdk = sumsub.init(token, renew).on('idCheck.onError', onError).build();
    sdk.launch(container);
    return () => sdk.destroy();
  },
});
