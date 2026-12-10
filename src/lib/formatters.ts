export function formatYer(amount: number): string {
  const rounded = Math.round(Number.isFinite(amount) ? amount : 0);
  return `${new Intl.NumberFormat('en-US').format(rounded)} ريال يمني`;
}

export function formatCompactYer(amount: number): string {
  const rounded = Math.round(Number.isFinite(amount) ? amount : 0);
  return `${new Intl.NumberFormat('en-US').format(rounded)} ر.ي`;
}

export function formatKwh(kwh: number): string {
  const safe = Number.isFinite(kwh) ? kwh : 0;
  return `${new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 2,
  }).format(safe)} ك.و.س`;
}

export function normalizeYemenPhone(phone: string): string {
  const digits = phone.replace(/[^0-9]/g, '');
  if (digits.startsWith('967')) return digits;
  if (digits.startsWith('0')) return `967${digits.slice(1)}`;
  if (digits.length === 9) return `967${digits}`;
  return digits;
}

export function buildArabicInvoiceMessage(params: {
  subscriberName: string;
  meterNumber: string;
  previousReading: number;
  currentReading: number;
  consumptionKwh: number;
  currentBillYer: number;
  previousDebtYer: number;
  totalDueYer: number;
  paidYer?: number;
  remainingBalanceYer?: number;
  stationName: string;
  messageType?: 'reading' | 'payment' | 'reminder';
}): string {
  const paidAmount = typeof params.paidYer === 'number' ? Math.round(params.paidYer) : 0;
  const remaining = typeof params.remainingBalanceYer === 'number'
    ? Math.round(params.remainingBalanceYer)
    : Math.max(0, Math.round(params.totalDueYer - paidAmount));

  if (params.messageType === 'reminder') {
    return `يرجى سرعة سداد ${Math.round(params.totalDueYer)} ريال لتفادي فصل التيار`;
  }

  if (params.messageType === 'payment') {
    if (remaining === 0) {
      return `تم سداد مبلغ الفاتورة، المتبقي صفر`;
    }
    if (paidAmount > 0) {
      return `تم سداد ${paidAmount} ريال / عليكم ${remaining} ريال`;
    }
    return `لم يتم سداد مبلغ بعد / عليكم ${remaining} ريال`;
  }

  if (paidAmount > 0) {
    if (remaining === 0) {
      return `تم سداد مبلغ الفاتورة، المتبقي صفر`;
    }
    return `تم سداد ${paidAmount} ريال / عليكم ${remaining} ريال`;
  }

  return `استهلكت ${params.consumptionKwh.toFixed(0)} ك للقراءة ${Math.round(params.currentReading)} المتأخرات ${Math.round(params.previousDebtYer)} ريال الرصيد عليكم ${Math.round(params.totalDueYer)} ريال`;
}

export function getSmsInvoiceUrl(phone: string, message: string): string {
  const digits = (phone || '').replace(/[^0-9]/g, '');
  const cleanPhone = digits.startsWith('967') && digits.length > 9 ? digits.slice(3) : digits;
  return `sms:${cleanPhone}?body=${encodeURIComponent(message)}`;
}

export function getConfiguredSmsGatewayUrl(): string {
  if (typeof window === 'undefined') return 'http://localhost:8080/sms';
  try {
    return window.localStorage.getItem('station_sms_gateway_url') || 'http://localhost:8080/sms';
  } catch {
    return 'http://localhost:8080/sms';
  }
}

export function setConfiguredSmsGatewayUrl(url: string): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = url.trim();
    if (clean) {
      window.localStorage.setItem('station_sms_gateway_url', clean);
    } else {
      window.localStorage.removeItem('station_sms_gateway_url');
    }
  } catch {
    // ignore storage restrictions
  }
}

export async function sendDirectStationSms(
  phone: string,
  message: string,
): Promise<{ success: boolean; method: string }> {
  const digits = (phone || '').replace(/[^0-9]/g, '');
  const cleanPhone = digits.startsWith('967') && digits.length > 9 ? digits.slice(3) : digits;

  if (!cleanPhone) {
    return { success: false, method: 'missing_phone' };
  }

  // 1. Check if running inside Android WebView / APK with JavaScript Bridge (SEND_SMS permission granted)
  if (typeof window !== 'undefined') {
    const win = window as unknown as {
      AndroidSmsBridge?: { sendSms?: (p: string, m: string) => unknown };
      Android?: { sendSms?: (p: string, m: string) => unknown };
    };
    const bridgeSend = win.AndroidSmsBridge?.sendSms ?? win.Android?.sendSms;
    if (typeof bridgeSend === 'function') {
      try {
        const res = bridgeSend.call(win.AndroidSmsBridge ?? win.Android, cleanPhone, message);
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          await Promise.race([
            res as Promise<unknown>,
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
        return { success: true, method: 'android_native_sms' };
      } catch {
        // fallback to gateway or sms intent
      }
    }
  }

  // 2. Check local Web SMS Gateway (Android HTTP SMS Gateway running on the same phone/LAN)
  const gatewayUrl = getConfiguredSmsGatewayUrl();
  if (gatewayUrl) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 900) : null;
    try {
      const res = await fetch(gatewayUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, message }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res.ok) {
        return { success: true, method: 'local_sms_gateway' };
      }
    } catch {
      // gateway not reachable or aborted cleanly
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 3. Fallback to system SMS URI via synthetic anchor click (never navigates/freezes SPA window)
  if (typeof document !== 'undefined') {
    try {
      const link = document.createElement('a');
      link.href = `sms:${cleanPhone}?body=${encodeURIComponent(message)}`;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        try {
          link.remove();
        } catch {
          // ignore cleanup failure
        }
      }, 0);
    } catch {
      // ignore fallback error
    }
  }
  return { success: true, method: 'sms_intent_fallback' };
}

export async function compressImageUnder150Kb(
  source: File | Blob | string,
): Promise<{ dataUrl: string; sizeKb: number }> {
  const img = new Image();
  img.crossOrigin = 'anonymous';

  const objectUrl =
    typeof source === 'string' ? source : URL.createObjectURL(source);

  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('تعذر تحميل صورة العداد للضغط'));
    img.src = objectUrl;
  });

  const maxWidth = 960;
  const scale = img.width > maxWidth ? maxWidth / img.width : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas context unavailable');
  }
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  if (typeof source !== 'string') {
    URL.revokeObjectURL(objectUrl);
  }

  let quality = 0.72;
  let dataUrl = canvas.toDataURL('image/jpeg', quality);
  let byteLength = Math.round((dataUrl.length * 3) / 4);

  while (byteLength > 148 * 1024 && quality > 0.25) {
    quality -= 0.1;
    dataUrl = canvas.toDataURL('image/jpeg', quality);
    byteLength = Math.round((dataUrl.length * 3) / 4);
  }

  return {
    dataUrl,
    sizeKb: Number((byteLength / 1024).toFixed(1)),
  };
}
