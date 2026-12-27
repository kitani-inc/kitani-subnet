// Keep critical styling inline. The optional media query only tightens spacing.
// All inputs are plain text, except absolute links supplied by the sender.
type Email = {
  section: string;
  title: string;
  message: string;
  code?: string;
  details?: ReadonlyArray<readonly [string, string]>;
  action?: {label: string; url: string};
  note?: string;
  footer?: string;
  settings?: string;
  unsubscribe?: string;
};

const escape = (value: string) => value.replace(/[&<>"']/g, c =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]!));
const lines = (value: string) => escape(value).replace(/\r\n?|\n/g, '<br>');
function href(url: string) {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error('Invalid email link');
  return escape(url);
}

const font = "font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,Helvetica,sans-serif";
const table = 'role="presentation" border="0" cellspacing="0" cellpadding="0"';
const wrap = 'word-wrap:break-word;overflow-wrap:anywhere;word-break:break-word';
const link = 'color:#c9ccd1;text-decoration:underline;text-decoration-color:#62666d;text-underline-offset:3px';

// Kitani's two tapered bars, drawn with borders so the mark works offline.
// Classic Outlook gets the live-text wordmark on its own.
const wordmark = `<table ${table}><tr>
  <!--[if !mso]><!--><td aria-hidden="true" width="20" style="width:20px;padding-right:8px;font-size:0;line-height:0">
    <div style="height:4px;background-color:#f7f8f8"></div>
    <div style="height:0;border-top:4px solid #f7f8f8;border-left:8px solid transparent;border-right:8px solid transparent"></div>
    <div style="height:4px"></div>
    <div style="height:0;border-bottom:4px solid #f7f8f8;border-left:8px solid transparent;border-right:8px solid transparent"></div>
    <div style="height:4px;background-color:#f7f8f8"></div>
  </td><!--<![endif]-->
  <td style="${font};font-size:24px;line-height:28px;font-weight:650;letter-spacing:-1px;color:#f7f8f8">kitani</td>
</tr></table>`;

function verification(code: string) {
  return `<table ${table} width="100%" style="table-layout:fixed"><tr>
    <td dir="ltr" align="center" bgcolor="#0e0f11" class="digits"
      style="border:1px solid #2e3035;border-radius:10px;padding:17px 0 17px 10px;font-family:'SF Mono',Menlo,Consolas,monospace;font-size:34px;line-height:42px;font-weight:500;letter-spacing:10px;color:#f7f8f8;user-select:all">${escape(code)}</td>
  </tr><tr><td align="center" style="${font};padding-top:12px;font-size:14px;line-height:21px;color:#b4b8bf">This code expires in 10 minutes.</td></tr></table>`;
}

function summary(details: NonNullable<Email['details']>) {
  return `<table width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="#0e0f11" style="table-layout:fixed;border:1px solid #2a2b30;border-radius:10px">
    ${details.map(([name, value], i) => {
      const style = `${font};${wrap};padding:13px 16px;line-height:22px;${i ? 'border-top:1px solid #232428' : ''}`;
      return `<tr><th scope="row" align="left" style="${style};font-size:14px;font-weight:400;color:#b4b8bf">${escape(name)}</th>
        <td align="right" style="${style};font-size:16px;font-weight:500;color:#f7f8f8;font-variant-numeric:tabular-nums">${lines(value)}</td></tr>`;
    }).join('')}
  </table>`;
}

function button({url, label}: NonNullable<Email['action']>) {
  return `<table ${table}><tr>
    <td align="center" bgcolor="#eceef1" style="border:1px solid #a9abb1;border-radius:999px;background-image:linear-gradient(180deg,#ffffff 0%,#eceef1 55%,#d9dbe0 100%);box-shadow:inset 0 1px 0 #fff,0 2px 0 #8d9096,0 5px 12px #08090a;mso-padding-alt:12px 22px">
      <a href="${href(url)}" style="${font};display:inline-block;padding:12px 22px;font-size:14px;line-height:20px;font-weight:600;letter-spacing:-0.1px;text-decoration:none;color:#0b0c0e;border-radius:999px">${escape(label)}</a>
    </td>
  </tr></table>`;
}

function footer({settings, unsubscribe, footer}: Email) {
  if (!settings) return footer ? lines(footer) : '';
  return `<a href="${href(settings)}" style="${link}">Manage email preferences</a>${unsubscribe
    ? `<br><a href="${href(unsubscribe)}" style="${link}">Unsubscribe from promotional emails</a>` : ''}
    <p style="margin:12px 0 0">Required security and legal notices remain enabled.<br>Kitani, Inc. · 16192 Coastal Highway, Lewes, DE 19958</p>`;
}

export function renderEmail(email: Email) {
  const {section, title, message, code, details, action, note} = email;
  const row = (content: string) => `<tr><td style="padding-top:24px">${content}</td></tr>`;
  const bottom = footer(email);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="supported-color-schemes" content="dark">
  <meta name="x-apple-disable-message-reformatting">
  <title>${escape(title)} · Kitani</title>
  <style>
    :root{color-scheme:dark}
    a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}
    @media screen and (max-width:520px){
      .shell{padding:32px 16px!important}
      .panel{padding:26px 20px!important}
      .heading{font-size:27px!important;line-height:32px!important}
      .digits{font-size:28px!important;line-height:36px!important;letter-spacing:7px!important;padding-left:7px!important}
    }
  </style>
</head>
<body bgcolor="#08090a" style="margin:0;padding:0;background-color:#08090a;${font};color:#f7f8f8;-webkit-text-size-adjust:100%">
  <div aria-hidden="true" style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escape(message.slice(0, 140))}</div>
  <table ${table} width="100%" bgcolor="#08090a"><tr><td class="shell" align="center" style="padding:56px 20px">
    <!--[if mso]><table ${table} width="544"><tr><td><![endif]-->
    <table ${table} width="100%" style="max-width:544px;table-layout:fixed">
      <tr><td style="padding:0 2px 24px">
        <table ${table} width="100%"><tr>
          <td>${wordmark}</td>
          <td align="right" style="${font};padding-left:12px;font-size:14px;line-height:21px;color:#a3a8b1">${escape(section)}</td>
        </tr></table>
      </td></tr>
      <tr><td class="panel" align="left" bgcolor="#111214" style="padding:34px 36px 36px;border:1px solid #232428;border-radius:14px;background-image:linear-gradient(180deg,#141517,#0f1012);box-shadow:inset 0 1px 0 #232428,0 18px 36px -18px #000">
        <table ${table} width="100%" style="table-layout:fixed">
          <tr><td style="${font};${wrap}">
            <h1 class="heading" style="margin:0;font-size:32px;line-height:38px;letter-spacing:-0.03em;font-weight:500;color:#f7f8f8;text-wrap:balance">${escape(title)}</h1>
            <p style="margin:14px 0 0;font-size:16px;line-height:25px;color:#b4b8bf">${lines(message)}</p>
          </td></tr>
          ${code ? row(verification(code)) : ''}
          ${details?.length ? row(summary(details)) : ''}
          ${action ? row(button(action)) : ''}
          ${note ? row(`<p style="${font};${wrap};margin:0;border-top:1px solid #2a2b30;padding-top:20px;font-size:14px;line-height:22px;color:#a3a8b1">${lines(note)}</p>`) : ''}
        </table>
      </td></tr>
      ${bottom ? `<tr><td align="left" style="${font};${wrap};padding:24px 2px 0;font-size:13px;line-height:21px;color:#8a8f98">${bottom}</td></tr>` : ''}
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr></table>
</body>
</html>`;
}
