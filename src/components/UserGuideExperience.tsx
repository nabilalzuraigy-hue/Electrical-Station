import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Fuel,
  Gauge,
  KeyRound,
  Monitor,
  Pause,
  Play,
  RotateCcw,
  Search,
  Smartphone,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { PAYMENT_METHOD_LABELS, type PaymentMethod } from '../types/station';
import collectorDashboardShot from '../assets/images/collector_field_dashboard_1796880737151.jpg';
import managerDashboardShot from '../assets/images/manager_station_dashboard_1796880736874.jpg';
import accountantDashboardShot from '../assets/images/accountant_desktop_dashboard_1796880738461.jpg';

export type GuideRoleId = 'collector' | 'accountant' | 'manager';

interface UserGuideExperienceProps {
  mode: 'intro' | 'modal';
  initialRole?: GuideRoleId;
  onEnterApp: () => void;
  onClose?: () => void;
}

interface GuideScene {
  id: number;
  roleLabel: string;
  title: string;
  subtitle: string;
  narration: string;
  durationMs: number;
  keyRules: string[];
}

interface DutyItem {
  id: string;
  category: string;
  title: string;
  detail: string;
}

interface SimMeterPreset {
  id: 'MECHANICAL' | 'LCD_SINGLE' | 'LCD_THREE' | 'LED' | 'SMART';
  label: string;
  screenLine1: string;
  screenLine2?: string;
  ignoredText: string;
  prevReading: number;
  suggestedKwh: number;
  accentLabel: string;
}

interface SimReceiptRow {
  id: string;
  slotIndex: number; // 0..4 collectors, 5 accountant office
  collectorLabel: string;
  subscriberName: string;
  method: PaymentMethod;
  amountYer: number;
  cycleShareYer: number;
  oldArrearsShareYer: number;
  isReversal?: boolean;
  reversedId?: string;
}

const GUIDE_SCENES: GuideScene[] = [
  {
    id: 1,
    roleLabel: 'مدير المحطة',
    title: 'التأسيس، توزيع المحصّلين، وضبط التعرفة',
    subtitle: 'انطلاقة منظمة للمحطة من اليوم الأول',
    narration:
      'يبدأ مدير المحطة برفع كشف Excel التأسيسي (أرقام 1–8999) وتحديد نوع كل مشترك (شهري 1-30 أو نصف شهري 1-15 / 16-30)، ثم يوزّع المشتركين على 5 محصّلين (منهم حميد عداعد رقم 1) ويعتمد التعرفة وحصص المولد.',
    durationMs: 6500,
    keyRules: [
      'أرقام المشتركين ثابتة 1–8999 بدون إعادة ترقيم',
      'كل محصّل مقصور على مشتركيه المعيّنين فقط',
      'اعتماد التعرفة وحصص المولد والبدء المباشر بالبيانات الرسمية',
    ],
  },
  {
    id: 2,
    roleLabel: 'المحصّل الميداني',
    title: 'تصوير العداد واعتماد القراءة الصحيحة',
    subtitle: 'استخراج رقم الاستهلاك kWh مع مقارنة العين البشرية',
    narration:
      'في الميدان يعمل المحصّل أوفلاين: الفلاش يشتغل تلقائياً لتصوير شاشة العداد بوضوح وأخذ رقم الاستهلاك الصحيح (kWh) فقط مع تجاهل الفولت والأمبير وما بعد الفاصلة، ولا يُحفظ شيء إلا بعد مراجعة الصورة وضغطة [اعتماد] أو [تعديل يدوي].',
    durationMs: 7000,
    keyRules: [
      'مراجعة صورة العداد بالعين البشرية قبل اعتماد القراءة',
      'عند التعديل اليدوي أو عدم وضوح الصورة يُرفع تنبيه فوري للمدير',
      'التحقق من مطابقة صورة العداد مع الرقم المدخل عند توفر الإنترنت',
    ],
  },
  {
    id: 3,
    roleLabel: 'المحصّل الميداني',
    title: 'الفاتورة الثابتة، سند القبض، وفصل المتأخرات',
    subtitle: 'القبض يخفض المتأخرات ولا يغيّر قيمة الفاتورة',
    narration:
      'تُحسب الفاتورة فوراً حسب التعرفة والحد الأدنى، وعند استلام دفعة جزئية أو كلية يُصدر سند قبض برقم تسلسلي مع فصل تحصيل الدورة الحالية عن المتأخرات القديمة، وإرسال إشعار SMS بالرصيد والمتبقي، ثم المزامنة التلقائية.',
    durationMs: 6500,
    keyRules: [
      'الفاتورة ثابتة لا تتغير بعد السداد',
      'المحصّل يرى سنداته التي سجلها هو فقط',
      'يُمنع تسجيل سداد لمشترك تابع لمحصّل آخر',
    ],
  },
  {
    id: 4,
    roleLabel: 'المحاسب المالي — كمبيوتر',
    title: 'لوحة المحاسب على الكمبيوتر: الكروت السبعة والدفتر المحاسبي',
    subtitle: 'مصممة للعمل بشكل كامل على جهاز الكمبيوتر — مطابقة لحظية دون تكرار',
    narration:
      'تم تصميم لوحة المحاسب لتعمل بشكل كامل على جهاز الكمبيوتر بشريط جانبي ثابت ومساحة واسعة للجداول، حيث يتجمع تحصيل المحصّلين الـ 5 الميدانيين فورياً مع تحصيل حامد الردمي (محاسب / مكتب) والمحافظ والحوالات في بطاقة موحدة واضحة، مع كشف حساب مدين/دائن لكل مشترك وترحيل أي فائض كرصيد دائن، والتصحيح في الوضع الرسمي عبر القيد العكسي فقط.',
    durationMs: 6800,
    keyRules: [
      'لوحة المحاسب مصممة للعمل بشكل كامل على جهاز الكمبيوتر لوضوح الكشوفات والجداول',
      'الإجمالي الكلي = تحصيل 5 محصلين ميدانيين + حامد الردمي (محاسب / مكتب)',
      'الرصيد الدائن يظهر في الدفتر المحاسبي تلقائياً، والتصحيح بالقيد العكسي فقط',
    ],
  },
  {
    id: 5,
    roleLabel: 'مدير المحطة',
    title: 'فاقد الحارات والدورات وفصل الإيراد عن الديزل',
    subtitle: 'كشف الفاقد >20% وحساب صافي الربح الحقيقي',
    narration:
      'يرتفع فاقد الحارات التي تتجاوز 20% للأعلى تلقائياً مع فصل الدورات (1-15 / 16-30 / 1-30)، وتُفصل وحدة الإيرادات تماماً عن الديزل والمصاريف حتى لا تظهر أرباح 100% وهمية عند عدم تسجيل الديزل.',
    durationMs: 7200,
    keyRules: [
      'الفاقد = حصة المولد - المباع (الطبيعي 10%–15%)',
      'إذا لم يسجل ديزل: تنبيه «لم يسجل ديزل بعد»',
      'صافي الربح = الإيرادات − (تكلفة الديزل + المصاريف)',
    ],
  },
];

const SIM_METERS: SimMeterPreset[] = [
  {
    id: 'MECHANICAL',
    label: 'ميكانيكي بكرات',
    screenLine1: '02458',
    ignoredText: '220V 10(40)A 50Hz · S/N 0004581',
    prevReading: 2410,
    suggestedKwh: 2458,
    accentLabel: 'نافذة البكرات — خذ الرقم الأصغر عند المنتصف',
  },
  {
    id: 'LCD_SINGLE',
    label: 'ديجيتال LCD أحادي',
    screenLine1: '01234.5 kWh',
    ignoredText: 'الكسور .5 والأصفار اليسرى',
    prevReading: 1180,
    suggestedKwh: 1234,
    accentLabel: 'شاشة رمادية — خذ الصحيح قبل الفاصلة فقط',
  },
  {
    id: 'LCD_THREE',
    label: 'ديجيتال LCD ثلاثي',
    screenLine1: '14592.6 kWh',
    screenLine2: 'U: 400V  I: 5.12A',
    ignoredText: 'سطر الفولت U والأمبير I وما بعد الفاصلة',
    prevReading: 14510,
    suggestedKwh: 14592,
    accentLabel: 'سطران — اقرأ سطر kWh وتجاهل سطر U/I',
  },
  {
    id: 'LED',
    label: 'ديجيتال LED سباعي',
    screenLine1: '00674.9',
    ignoredText: 'كسر .9 الأحمر والأصفار على اليسار',
    prevReading: 620,
    suggestedKwh: 674,
    accentLabel: 'شاشة حمراء سباعية — انتبه للتمييز بين 8 و 9',
  },
  {
    id: 'SMART',
    label: 'ديجيتال ذكي Smart',
    screenLine1: '00215.8 kWh',
    screenLine2: 'POWER: 1.24 kW · 10/09/2026',
    ignoredText: 'صفحة POWER kW والتاريخ والوقت',
    prevReading: 175,
    suggestedKwh: 215,
    accentLabel: 'شاشة دورية — اعتمد صفحة kWh وارفض kW',
  },
];

const ROLE_DUTIES: Record<
  GuideRoleId,
  {
    name: string;
    codePrefix: string;
    summary: string;
    duties: DutyItem[];
  }
> = {
  collector: {
    name: 'المحصّل الميداني',
    codePrefix: 'COL-...',
    summary:
      'مسؤول الميدان عن تصوير عدادات مشتركيه واعتماد القراءة بدقة، وإصدار الفواتير وسندات القبض أوفلاين وأونلاين.',
    duties: [
      {
        id: 'col-1',
        category: 'الدخول والأمان',
        title: 'ربط الجهاز بكود المحصّل ورمز PIN',
        detail:
          'الدخول بكود التفعيل الخاص بالمحصّل وإنشاء رمز PIN من 4 أرقام مربوط بالهاتف، مع تطبيق أوضاع الصلاحيات الفورية من المدير (كامل / قراءة فقط / تسجيل بدون إرسال / موقوف).',
      },
      {
        id: 'col-2',
        category: 'العزل والنطاق',
        title: 'الالتزام بالمشتركين المعيّنين فقط',
        detail:
          'لا يظهر للمحصّل سوى مشتركيه وحاراته المخصصة، ويمنع النظام كلياً عرض أو تعديل أو تسجيل قراءة أو سداد لأي مشترك تابع لمحصّل آخر.',
      },
      {
        id: 'col-3',
        category: 'خط السير والبحث',
        title: 'إدارة خط السير والبحث السريع',
        detail:
          'ترتيب الزيارات حسب تسلسل خط السير في الحارة، والبحث السريع برقم المشترك (1–8999) أو رقم العداد أو آخر 3–4 أرقام أو الاسم أو الهاتف، مع خيار استيراد كشف محلي عند الطوارئ.',
      },
      {
        id: 'col-4',
        category: 'قراءة العدادات',
        title: 'التصوير الواضح وإعداد الصورة أوفلاين',
        detail:
          'تشغيل الفلاش تلقائياً في الإضاءة الضعيفة، والتقاط صورة واضحة لشاشة العداد وتكبير الأرقام لمراجعتها بسرعة وحفظها محلياً دون إنترنت.',
      },
      {
        id: 'col-5',
        category: 'قراءة العدادات',
        title: 'تسجيل رقم kWh الصحيح وتجاهل البيانات المشتتة',
        detail:
          'قراءة رقم الاستهلاك الصحيح (kWh) فقط لجميع أنواع العدادات الخمسة، مع تجاهل القدرة اللحظية kW، الفولت والأمبير V/A، التاريخ، الكسور العشرية، الأرقام الحمراء، الأصفار اليسرى، والرقم التسلسلي.',
      },
      {
        id: 'col-6',
        category: 'الاعتماد والمطابقة',
        title: 'مبدأ الاعتماد والمراجعة بالعين البشرية',
        detail:
          'مقارنة الصورة الأصلية للعداد بالرقم المدخل قبل الحفظ؛ وإذا كانت الصورة غير واضحة أو مشوشة يجب اختيار «أعد التصوير» دون تخمين.',
      },
      {
        id: 'col-7',
        category: 'الحالات الخاصة',
        title: 'معالجة القراءة المساوية والأقل والشاذة وبدون صورة',
        detail:
          'اعتماد المطابقة للسابقة كـ «استهلاك صفر - بيت مغلق»؛ وتوقيف القراءة الأقل لاختيار السبب (تغيير العداد وتصوير الجديد، تصفير، أو خطأ سابق) بموافقة المدير؛ وتوثيق التعديل اليدوي أو الاستهلاك المرتفع (≥ 3 أضعاف المتوسط) أو القراءة بدون صورة مع إشعار فوري للمدير.',
      },
      {
        id: 'col-8',
        category: 'المزامنة والمطابقة',
        title: 'المزامنة التلقائية ومراجعة تطابق الصور',
        detail:
          'رفع القراءات والسندات تلقائياً فور عودة الشبكة، مع مراجعة تطابق صورة العداد وإشعار مدير المحطة تلقائياً عند وجود اختلاف بين الرقم المعتمد وصورة العداد.',
      },
      {
        id: 'col-9',
        category: 'التحصيل والفواتير',
        title: 'احتساب الفاتورة، إصدار سند القبض، وفصل المتأخرات',
        detail:
          'احتساب قيمة الاستهلاك والحد الأدنى دون تغيير قيمة الفاتورة بعد الدفع؛ تسجيل التحصيل الجزئي أو الكلي الذي ينقص المتأخرات فقط، ومراجعة قسم «سندات القبض المسجّلة بواسطتي».',
      },
      {
        id: 'col-10',
        category: 'الإرسال والتقارير',
        title: 'مشاركة الفاتورة وتصدير Excel',
        detail:
          'إرسال نص الفاتورة أو سند القبض أو التذكير بالمتأخرات عبر رسائل SMS، وتصدير سجل قراءات المحصّل إلى Excel.',
      },
    ],
  },
  accountant: {
    name: 'المحاسب المالي',
    codePrefix: 'ACC-...',
    summary:
      'تم تصميم لوحة المحاسب لتعمل بشكل كامل على جهاز الكمبيوتر — المرجع المالي للمحطة لمتابعة تحصيل المحصّلين الخمسة وحامد الردمي (محاسب / مكتب) والمحافظ والحوالات، وإدارة الدفتر المحاسبي والقيد العكسي.',
    duties: [
      {
        id: 'acc-1',
        category: 'بيئة العمل والأمان',
        title: 'لوحة مكتبية كاملة على الكمبيوتر ودخول مؤمّن',
        detail:
          'تم تصميم لوحة المحاسب لتعمل بشكل كامل على جهاز الكمبيوتر (سايدبار ثابت وجداول واسعة لقراءة الكشوفات وسجل السندات بدون سكرول)، مع الدخول بكود التفعيل (`ACC-...`) ورمز PIN أو رقم الهاتف وكلمة المرور وإمكانية تعديلها من الشريط العلوي.',
      },
      {
        id: 'acc-2',
        category: 'لوحة الكروت السبعة',
        title: 'متابعة تحصيل الـ 5 محصّلين الميدانيين + المحاسب / المحصل المكتبي',
        detail:
          'مراقبة التحصيل لحظياً (1–5 المحصلون الميدانيون، وبطاقة موحّدة واحدة باسم تحصيل حامد الردمي - محاسب / مكتب، والإجمالي الكلي = مجموع الـ 5 محصلين + حامد الردمي) لليوم أو لكل الأيام بدون أي تكرار.',
      },
      {
        id: 'acc-3',
        category: 'وسائل الدفع',
        title: 'تسجيل السداد النقدي والمحافظ الإلكترونية والحوالات',
        detail:
          'تسجيل أي سداد جزئي أو كلي عبر النقد أو محافظ جيب / فلوسك / جوالي / ون كاش أو الحوالة المصرفية مع التحقق من رقم المرجع ومنع تكرار السند لنفس المعاملة.',
      },
      {
        id: 'acc-4',
        category: 'الأرصدة والفصل',
        title: 'حفظ ثبات الفواتير، فصل المتأخرات، وترحيل الرصيد الدائن',
        detail:
          'السداد يخفض المتأخرات فقط ولا يغيّر قيمة الفاتورة أبداً؛ مع فصل تحصيل ومتأخرات الدورة الحالية عن المتأخرات القديمة، وترحيل أي مبلغ زائد تلقائياً كـ «رصيد دائن» للمشترك.',
      },
      {
        id: 'acc-5',
        category: 'الدفتر المحاسبي',
        title: 'إصدار ومراجعة كشف حساب المشترك التفصيلي',
        detail:
          'عرض كافة الحركات (الرصيد الافتتاحي، الفواتير، السندات، القيد العكسي، المدين، الدائن، الرصيد المتبقي، والرصيد الدائن) مع الفلترة حسب وسيلة الدفع أو حالة الحساب.',
      },
      {
        id: 'acc-6',
        category: 'الحوكمة ومنع الحذف',
        title: 'الالتزام بالوضع الرسمي والتصحيح بالقيد العكسي فقط',
        detail:
          'يُمنع حذف أي سند أو فاتورة نهائياً في الوضع الرسمي؛ عند وجود خطأ إدخال يتم تنفيذ «قيد عكسي» يوثّق السبب ويعيد الأثر المحاسبي لرصيد المشترك بدقة.',
      },
      {
        id: 'acc-7',
        category: 'سجل المشتركين',
        title: 'إضافة مشترك جديد وإكمال أو تبديل رقم العداد فقط',
        detail:
          'إضافة مشترك جديد برقم ثابت (1–8999) بدون إعادة ترتيب، وتحديث رقم العداد التالف أو المفقود دون المساس بالرصيد المالي أو القراءة السابقة.',
      },
      {
        id: 'acc-8',
        category: 'التقارير والكشوفات',
        title: 'تصدير كشوف Excel وطباعة الجرد اليومي',
        detail:
          'تصدير وطباعة كشف التحصيل اليومي الموحّد Excel وكشف حساب المشترك Excel للمراجعة والتدقيق المالي.',
      },
    ],
  },
  manager: {
    name: 'مدير المحطة',
    codePrefix: 'MGR-...',
    summary:
      'صاحب الصلاحية التشغيلية والرقابية الكاملة على التأسيس، توزيع المحصّلين، مراقبة الفاقد، تنبيهات الغش، وفصل الإيراد عن الديزل والأرباح.',
    duties: [
      {
        id: 'mgr-1',
        category: 'التأسيس والإطلاق',
        title: 'استيراد كشف التأسيس Excel والبدء الرسمي',
        detail:
          'تحميل قالب Excel التأسيسي، رفع المشتركين (1–8999) مع تحديد نوع المشترك (شهري / نصف شهري) والدورة (1-30 / 1-15 / 16-30)، وتفعيل التشغيل الرسمي للمحطة مباشرة.',
      },
      {
        id: 'mgr-2',
        category: 'إدارة الطاقم',
        title: 'إصدار أكواد المحصّلين والمحاسبين وتوزيع المشتركين',
        detail:
          'إنشاء أكواد المحصّلين (5+ محصّلين) وحسابات المحاسبين، تعيين المشتركين أو إعادة توزيعهم (فردياً أو دفعة واحدة) على كل محصّل بحيث يرى مشتركيه فقط.',
      },
      {
        id: 'mgr-3',
        category: 'الصلاحيات والأمان',
        title: 'ضبط صلاحيات المحصّلين الأربع والإيقاف اللحظي',
        detail:
          'التبديل الفوري لوضع كل محصّل (كامل، قراءة فقط، تسجيل بدون إرسال، أو إيقاف فوري) والتحكم بصلاحيات القراءة والقبض وإرسال الفواتير وعرض المتأخرات.',
      },
      {
        id: 'mgr-4',
        category: 'التعرفة والمولد',
        title: 'تحديد سعر الكيلووات والحد الأدنى وحصص المولد للدورات',
        detail:
          'تحديث تعرفة الكيلووات والحد الأدنى وقراءة المولد الرئيسي، وإدخال حصة المولد لكل حارة ولكل دورة (1-15 / 16-30 / 1-30) بشكل مستقل دون مسح الدورات القديمة، وتفعيل مطابقة صور العدادات.',
      },
      {
        id: 'mgr-5',
        category: 'كشف الفاقد',
        title: 'متابعة جدول الفاقد حسب الحارة ونوع المشترك والدورة',
        detail:
          'فصل المشترك الشهري عن النصف شهري في جدول الفاقد، مراقبة معادلة (الفاقد = حصة المولد − المباع)، ورفع الحارات التي تتجاوز 20% للأعلى تلقائياً مقارنة بالمعدل الطبيعي (10%–15%).',
      },
      {
        id: 'mgr-6',
        category: 'الرقابة والتنبيهات',
        title: 'مراجعة إشعارات التلاعب، عدم التطابق، والاستهلاك الشاذ',
        detail:
          'فحص صور العدادات المكبّرة عند عدم تطابق القراءة أو التعديل اليدوي أو الاستهلاك الشاذ (≥ 3 أضعاف المتوسط) أو القراءة الأقل/تغيير العداد أو عدم التصوير، واتخاذ قرار القبول أو الرفض.',
      },
      {
        id: 'mgr-7',
        category: 'المتابعة المالية',
        title: 'مراقبة الكروت السبعة للتحصيل وسندات القبض',
        detail:
          'مراقبة الكروت السبعة للتحصيل لحظياً وفصل تحصيل الدورة الحالية عن المتأخرات القديمة ومتابعة سندات القبض المزامنة بدون تكرار.',
      },
      {
        id: 'mgr-8',
        category: 'الديزل والأرباح',
        title: 'فصل الإيرادات عن الديزل والمصاريف واستخراج صافي الربح',
        detail:
          'تسجيل مشتريات الديزل (لترات × سعر) ومصاريف الصيانة والرواتب؛ ومراجعة وحدة الإيرادات المستقلة، وحدة الديزل المستقلة، ووحدة صافي الربح مع منع نسبة ربح 100% عند عدم تسجيل الديزل.',
      },
      {
        id: 'mgr-9',
        category: 'التقارير النهائية',
        title: 'تصدير التقارير التشغيلية والمالية الشاملة Excel',
        detail:
          'تصدير تقرير المحطة الكامل إلى Excel لمراجعة الإدارة ومطابقة نهاية الشهر.',
      },
    ],
  },
};

interface DashboardScreenshotItem {
  id: GuideRoleId;
  roleLabel: string;
  deviceLabel: string;
  isDesktop: boolean;
  title: string;
  description: string;
  imageSrc: string;
  imageAlt: string;
}

const DASHBOARD_SCREENSHOTS: DashboardScreenshotItem[] = [
  {
    id: 'collector',
    roleLabel: 'المحصّل الميداني',
    deviceLabel: 'تطبيق الجوال الميداني',
    isDesktop: false,
    title: 'شاشة خط السير وتفاصيل المشترك بنظام التابات',
    description:
      'بحث سريع برقم المشترك أو آخر 3–4 أرقام، فلتر الشوارع، و4 تابات ثابتة (القراءة، الفاتورة، السداد، الرسائل والسندات) للعمل السريع في الميدان بدون سكرول طويل.',
    imageSrc: collectorDashboardShot,
    imageAlt: 'لقطة حقيقية من داخل واجهة المحصل الميداني',
  },
  {
    id: 'manager',
    roleLabel: 'مدير المحطة',
    deviceLabel: 'واجهة المدير على الجوال',
    isDesktop: false,
    title: 'لوحة المدير — 5 شاشات مستقلة وشريط تنقل سفلي',
    description:
      'متابعة لحظية للملخص، تحصيل المحصلين الـ 5 والمحاسب، الفاقد والتوليد والتعرفة، توزيع المشتركين، وإعدادات كشف التأسيس دون تشتيت.',
    imageSrc: managerDashboardShot,
    imageAlt: 'لقطة حقيقية من داخل لوحة مدير المحطة',
  },
  {
    id: 'accountant',
    roleLabel: 'المحاسب المالي',
    deviceLabel: 'مصممة للعمل بشكل كامل على الكمبيوتر',
    isDesktop: true,
    title: 'لوحة المحاسب المكتبية — سايدبار ثابت وجداول واسعة',
    description:
      'تم تصميم لوحة المحاسب لتعمل بشكل كامل على جهاز الكمبيوتر لعرض الكروت السبعة وسجل السندات والدفتر المحاسبي والسداد اليدوي في عمودين واضحين بدون سكرول طولي.',
    imageSrc: accountantDashboardShot,
    imageAlt: 'لقطة حقيقية من داخل لوحة المحاسب على جهاز الكمبيوتر',
  },
];

export const UserGuideExperience: React.FC<UserGuideExperienceProps> = ({
  mode,
  initialRole = 'collector',
  onEnterApp,
  onClose,
}) => {
  const [activeNav, setActiveNav] = useState<'video' | 'screens' | 'sim' | 'duties'>('video');
  const [expandedShot, setExpandedShot] = useState<DashboardScreenshotItem | null>(null);

  // --- Video Player State ---
  const [sceneIndex, setSceneIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [playbackSpeed, setPlaybackSpeed] = useState<1 | 1.5>(1);
  const [sceneProgress, setSceneProgress] = useState(0); // 0..1 within current scene
  const lastFrameRef = useRef<number | null>(null);

  const currentScene = GUIDE_SCENES[sceneIndex];

  useEffect(() => {
    if (!isPlaying) {
      lastFrameRef.current = null;
      return;
    }

    let rafId = 0;
    const duration = currentScene.durationMs / playbackSpeed;

    const tick = (now: number) => {
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const dt = now - lastFrameRef.current;
      lastFrameRef.current = now;

      setSceneProgress((prev) => {
        const next = prev + dt / duration;
        if (next >= 1) {
          setSceneIndex((idx) => (idx + 1) % GUIDE_SCENES.length);
          return 0;
        }
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      lastFrameRef.current = null;
    };
  }, [isPlaying, playbackSpeed, currentScene.durationMs]);

  const handleSelectScene = (idx: number) => {
    setSceneIndex(idx);
    setSceneProgress(0);
    lastFrameRef.current = null;
  };

  // --- Interactive Simulation State ---
  const [simRole, setSimRole] = useState<GuideRoleId>(initialRole);

  // 1) Collector Sim State
  const [simMeterIdx, setSimMeterIdx] = useState(2); // LCD_THREE default
  const [simConfidenceMode, setSimConfidenceMode] = useState<'high' | 'low' | 'blur'>('high');
  const [simReadingCase, setSimReadingCase] = useState<
    'normal' | 'closed_zero' | 'manual_edit' | 'lower_replaced'
  >('normal');
  const [simKwhPrice] = useState(350);
  const [simOldDebt] = useState(4500);
  const [simCollectorPayment, setSimCollectorPayment] = useState('10000');
  const [simApprovedAction, setSimApprovedAction] = useState<
    null | 'APPROVED' | 'EDITED' | 'RETAKE'
  >(null);

  const simMeter = SIM_METERS[simMeterIdx];

  const simEffectiveCurrentReading = useMemo(() => {
    if (simConfidenceMode === 'blur') return simMeter.prevReading;
    if (simReadingCase === 'closed_zero') return simMeter.prevReading;
    if (simReadingCase === 'manual_edit') return simMeter.suggestedKwh + 18;
    if (simReadingCase === 'lower_replaced') return 45; // New meter
    return simMeter.suggestedKwh;
  }, [simMeter, simConfidenceMode, simReadingCase]);

  const simConsumptionKwh = useMemo(() => {
    if (simConfidenceMode === 'blur') return 0;
    if (simReadingCase === 'closed_zero') return 0;
    if (simReadingCase === 'lower_replaced') return simEffectiveCurrentReading;
    return Math.max(0, simEffectiveCurrentReading - simMeter.prevReading);
  }, [simConfidenceMode, simReadingCase, simEffectiveCurrentReading, simMeter.prevReading]);

  const simFixedBillYer = Math.round(simConsumptionKwh * simKwhPrice);
  const simPaidNum = Math.max(0, Number(simCollectorPayment) || 0);
  // Old arrears paid first (FIFO), then current cycle bill; invoice itself NEVER changes
  const simPaidToOldYer = Math.min(simOldDebt, simPaidNum);
  const simPaidToCurrentYer = Math.min(
    simFixedBillYer,
    Math.max(0, simPaidNum - simPaidToOldYer),
  );
  const simRemainingOldYer = Math.max(0, simOldDebt - simPaidToOldYer);
  const simRemainingCurrentYer = Math.max(0, simFixedBillYer - simPaidToCurrentYer);
  const simSurplusCreditYer = Math.max(
    0,
    simPaidNum - simPaidToOldYer - simPaidToCurrentYer,
  );

  // 2) Accountant Sim State (7 Cards + Ledger + Reversal)
  const [simAccReceipts, setSimAccReceipts] = useState<SimReceiptRow[]>([
    {
      id: 'RC-101',
      slotIndex: 0,
      collectorLabel: 'محصل حميد عداعد',
      subscriberName: '#104 علي صالح',
      method: 'cash',
      amountYer: 18500,
      cycleShareYer: 14000,
      oldArrearsShareYer: 4500,
    },
    {
      id: 'RC-102',
      slotIndex: 1,
      collectorLabel: 'محصل 2 - ياسر',
      subscriberName: '#218 سالم أحمد',
      method: 'cash',
      amountYer: 12000,
      cycleShareYer: 12000,
      oldArrearsShareYer: 0,
    },
    {
      id: 'RC-103',
      slotIndex: 5,
      collectorLabel: 'حامد الردمي (محاسب / مكتب)',
      subscriberName: '#4000 محي الدين اليمني',
      method: 'jeeb',
      amountYer: 15520,
      cycleShareYer: 10000,
      oldArrearsShareYer: 5000,
    },
  ]);
  const [simNewSlot, setSimNewSlot] = useState(0);
  const [simNewMethod, setSimNewMethod] = useState<PaymentMethod>('cash');
  const [simNewAmount, setSimNewAmount] = useState('8000');

  const simSlotLabels = [
    '1. تحصيل محصل حميد عداعد',
    '2. تحصيل محصل 2',
    '3. تحصيل محصل 3',
    '4. تحصيل محصل 4',
    '5. تحصيل محصل 5',
    '6. تحصيل حامد الردمي - محاسب / مكتب',
  ];

  const simSlotTotals = useMemo(() => {
    const totals = [0, 0, 0, 0, 0, 0];
    let walletsTotal = 0;
    for (const r of simAccReceipts) {
      if (r.slotIndex === 5 && r.method !== 'cash') {
        walletsTotal += r.amountYer;
      } else if (r.slotIndex >= 0 && r.slotIndex <= 5) {
        totals[r.slotIndex] += r.amountYer;
      }
    }
    const collectorSum = totals.slice(0, 5).reduce((a, b) => a + b, 0);
    const grandTotal = collectorSum + totals[5];
    return { totals, walletsTotal, grandTotal };
  }, [simAccReceipts]);

  const handleAddSimReceipt = () => {
    const amt = Math.max(500, Math.round(Number(simNewAmount) || 0));
    const cyclePart = Math.round(amt * 0.7);
    const oldPart = amt - cyclePart;
    const nextRow: SimReceiptRow = {
      id: `RC-${104 + simAccReceipts.length}`,
      slotIndex: simNewSlot,
      collectorLabel: simSlotLabels[simNewSlot].replace(/^\d+\.\s*تحصيل\s*/, ''),
      subscriberName: `#${305 + simAccReceipts.length} مشترك جديد`,
      method: simNewSlot === 5 ? simNewMethod : 'cash',
      amountYer: amt,
      cycleShareYer: cyclePart,
      oldArrearsShareYer: oldPart,
    };
    setSimAccReceipts((prev) => [nextRow, ...prev]);
  };

  const handleReverseSimReceipt = (row: SimReceiptRow) => {
    if (row.isReversal) return;
    const alreadyReversed = simAccReceipts.some((r) => r.reversedId === row.id);
    if (alreadyReversed) return;
    const revRow: SimReceiptRow = {
      id: `REV-${row.id}`,
      slotIndex: row.slotIndex,
      collectorLabel: row.collectorLabel,
      subscriberName: row.subscriberName,
      method: row.method,
      amountYer: -row.amountYer,
      cycleShareYer: -row.cycleShareYer,
      oldArrearsShareYer: -row.oldArrearsShareYer,
      isReversal: true,
      reversedId: row.id,
    };
    setSimAccReceipts((prev) => [revRow, ...prev]);
  };

  // 3) Manager Sim State (Loss + Diesel/Profit Separation)
  const [simLossCycle, setSimLossCycle] = useState<'1-15' | '16-30' | '1-30'>('1-15');
  const [simGenShareKwh, setSimGenShareKwh] = useState(5000);
  const [simSoldKwh, setSimSoldKwh] = useState(3850);
  const [simDieselRecorded, setSimDieselRecorded] = useState(false);
  const [simDieselLiters, setSimDieselLiters] = useState(1400);
  const [simDieselPricePerLiter, setSimDieselPricePerLiter] = useState(1250);
  const [simOtherExpensesYer, setSimOtherExpensesYer] = useState(420000);

  const simLossKwh = Math.max(0, simGenShareKwh - simSoldKwh);
  const simLossPct = simGenShareKwh > 0 ? (simLossKwh / simGenShareKwh) * 100 : null;
  const simLossCritical = simLossPct !== null && simLossPct > 20;
  const simLossNormal = simLossPct !== null && simLossPct >= 10 && simLossPct <= 15;

  const simRevenueYer = 3450000; // Independent Revenue Unit
  const simDieselCostYer = simDieselRecorded
    ? Math.max(0, simDieselLiters) * Math.max(0, simDieselPricePerLiter)
    : 0;
  const simTotalCostYer = simDieselCostYer + Math.max(0, simOtherExpensesYer);
  const simNetProfitYer = simRevenueYer - simTotalCostYer;

  // --- Complete Duties Checklist State ---
  const [dutiesRole, setDutiesRole] = useState<'all' | GuideRoleId>('all');
  const [dutiesSearch, setDutiesSearch] = useState('');
  const [checkedDuties, setCheckedDuties] = useState<Record<string, boolean>>({});

  const toggleDutyCheck = (id: string) => {
    setCheckedDuties((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const totalDutiesCount =
    ROLE_DUTIES.collector.duties.length +
    ROLE_DUTIES.accountant.duties.length +
    ROLE_DUTIES.manager.duties.length;
  const checkedCount = Object.values(checkedDuties).filter(Boolean).length;

  const visibleDutyGroups = useMemo(() => {
    const roles: GuideRoleId[] =
      dutiesRole === 'all' ? ['collector', 'accountant', 'manager'] : [dutiesRole];
    const q = dutiesSearch.trim().toLowerCase();
    return roles
      .map((rId) => {
        const cfg = ROLE_DUTIES[rId];
        const filtered = cfg.duties.filter(
          (d) =>
            !q ||
            d.title.toLowerCase().includes(q) ||
            d.detail.toLowerCase().includes(q) ||
            d.category.toLowerCase().includes(q),
        );
        return { roleId: rId, ...cfg, duties: filtered };
      })
      .filter((g) => g.duties.length > 0);
  }, [dutiesRole, dutiesSearch]);

  const scrollToSection = (tab: 'video' | 'screens' | 'sim' | 'duties') => {
    setActiveNav(tab);
    const el = document.getElementById(`guide-section-${tab}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div
      dir="rtl"
      className={
        mode === 'modal'
          ? 'fixed inset-0 z-50 bg-slate-950/80 overflow-y-auto'
          : 'min-h-[100dvh] w-full bg-slate-50 text-slate-900'
      }
    >
      <div
        className={
          mode === 'modal'
            ? 'min-h-screen bg-slate-50 text-slate-900 max-w-6xl mx-auto my-0 sm:my-6 sm:rounded-3xl overflow-hidden shadow-2xl border border-slate-200'
            : 'min-h-[100dvh] flex flex-col bg-slate-50 text-slate-900'
        }
      >
        {/* Clean 3-Zone Top Bar */}
        <header className="sticky top-0 z-30 safe-top bg-white/95 backdrop-blur-md border-b border-slate-200">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 min-h-16 py-2.5 flex items-center justify-between gap-4 sm:gap-8">
            <div className="text-base sm:text-lg font-extrabold tracking-tight text-slate-900 whitespace-nowrap shrink-0 flex items-center gap-2">
              <Zap className="w-5 h-5 text-teal-700 shrink-0" />
              <span>نظام إدارة الكهرباء التجارية</span>
            </div>

            <nav className="hidden md:flex items-center gap-6 text-sm font-bold text-slate-600">
              <button
                type="button"
                onClick={() => scrollToSection('video')}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  activeNav === 'video'
                    ? 'border-teal-700 text-teal-800'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                الفيديو التعريفي
              </button>
              <button
                type="button"
                onClick={() => scrollToSection('screens')}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  activeNav === 'screens'
                    ? 'border-teal-700 text-teal-800'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                صور اللوحات
              </button>
              <button
                type="button"
                onClick={() => scrollToSection('sim')}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  activeNav === 'sim'
                    ? 'border-teal-700 text-teal-800'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                المحاكاة التفاعلية
              </button>
              <button
                type="button"
                onClick={() => scrollToSection('duties')}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  activeNav === 'duties'
                    ? 'border-teal-700 text-teal-800'
                    : 'border-transparent hover:text-slate-900'
                }`}
              >
                المهام والواجبات
              </button>
            </nav>

            <div className="flex items-center gap-2 shrink-0">
              {mode === 'modal' && onClose ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-extrabold rounded-xl inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                  إغلاق الدليل
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onEnterApp}
                  className="min-h-[44px] px-4 sm:px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-extrabold rounded-xl shadow-sm inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <span>الدخول للتطبيق</span>
                  <ArrowLeft className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Mobile quick jump strip */}
          <div className="flex md:hidden items-center justify-around border-t border-slate-100 bg-slate-50 px-2 py-1.5 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => scrollToSection('video')}
              className={`px-2.5 py-1.5 rounded-lg whitespace-nowrap ${
                activeNav === 'video' ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600'
              }`}
            >
              الفيديو
            </button>
            <button
              type="button"
              onClick={() => scrollToSection('screens')}
              className={`px-2.5 py-1.5 rounded-lg whitespace-nowrap ${
                activeNav === 'screens' ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600'
              }`}
            >
              صور اللوحات
            </button>
            <button
              type="button"
              onClick={() => scrollToSection('sim')}
              className={`px-2.5 py-1.5 rounded-lg whitespace-nowrap ${
                activeNav === 'sim' ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600'
              }`}
            >
              المحاكاة
            </button>
            <button
              type="button"
              onClick={() => scrollToSection('duties')}
              className={`px-2.5 py-1.5 rounded-lg whitespace-nowrap ${
                activeNav === 'duties' ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600'
              }`}
            >
              المهام
            </button>
          </div>
        </header>

        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-10">
          {/* Hero Intro */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-500">
              <span>دليل التشغيل الرسمي</span>
              <span aria-hidden="true">·</span>
              <span>المحصّل الميداني</span>
              <span aria-hidden="true">·</span>
              <span>المحاسب المالي</span>
              <span aria-hidden="true">·</span>
              <span>مدير المحطة</span>
            </div>

            <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
              <div className="space-y-2 max-w-3xl">
                <h1 className="text-2xl sm:text-4xl font-extrabold text-slate-900 leading-tight [text-wrap:balance]">
                  دليل التشغيل الكامل والمحاكاة التفاعلية لمحطة الكهرباء التجارية
                </h1>
                <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                  شاهد فيديو الأنيميشن التوضيحي لدورة العمل الكاملة، جرّب كل أداة بمحاكاة حسابية وميدانية حقيقية، وراجع كافة المهام والواجبات دون نقص قبل بدء العمل.
                </p>
              </div>

              {mode === 'intro' && (
                <button
                  type="button"
                  onClick={onEnterApp}
                  className="min-h-[48px] px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white text-sm font-extrabold rounded-xl inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <KeyRound className="w-4 h-4 text-emerald-400" />
                  <span>لديك كود تفعيل؟ انتقل لشاشة الدخول</span>
                </button>
              )}
            </div>
          </section>

          {/* ==========================================================
              SECTION 1: ANIMATED VIDEO EXPLAINER (5 SYNCED SCENES)
             ========================================================== */}
          <section id="guide-section-video" className="scroll-mt-24 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg sm:text-2xl font-extrabold text-slate-900">
                  01. الفيديو التعريفي المتحرك — دورة العمل الكاملة
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                  عرض مرئي متحرك بالمشاهد يشرح رحلة الكيلووات والريال من المولد حتى صافي الربح
                </p>
              </div>

              <div className="flex items-center gap-2 text-xs font-mono-nums text-slate-600">
                <span>
                  المشهد {sceneIndex + 1} / {GUIDE_SCENES.length}
                </span>
                <span aria-hidden="true">·</span>
                <span>{currentScene.roleLabel}</span>
              </div>
            </div>

            <div className="rounded-3xl overflow-hidden border border-slate-200 bg-[#041224] text-white shadow-xl">
              {/* Animated Motion Stage */}
              <div className="grid grid-cols-1 lg:grid-cols-12 items-stretch">
                {/* Visual Motion Canvas (7 cols) */}
                <div className="lg:col-span-7 p-5 sm:p-7 bg-gradient-to-br from-[#041224] via-[#062738] to-[#053328] flex flex-col justify-between min-h-[340px] sm:min-h-[390px] border-b lg:border-b-0 lg:border-l border-white/10 relative overflow-hidden">
                  <div className="flex items-center justify-between gap-2 text-xs text-emerald-200/90 font-semibold">
                    <span>{currentScene.roleLabel}</span>
                    <span className="font-mono-nums">
                      0{sceneIndex + 1} / 0{GUIDE_SCENES.length}
                    </span>
                  </div>

                  {/* Scene-Specific Motion Stage */}
                  <div key={currentScene.id} className="my-auto py-4 animate-guide-scene">
                    {sceneIndex === 0 && (
                      <div className="space-y-4">
                        <div className="rounded-2xl bg-white/10 border border-white/15 p-4 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-11 h-11 rounded-xl bg-emerald-500/20 text-emerald-300 inline-flex items-center justify-center shrink-0">
                              <FileSpreadsheet className="w-6 h-6" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-sm font-extrabold text-white truncate">
                                استيراد كشف التأسيس Excel (1 – 8999)
                              </div>
                              <div className="text-xs text-emerald-100/80 truncate">
                                تحديد النوع: شهري (1-30) / نصف شهري (1-15 و 16-30)
                              </div>
                            </div>
                          </div>
                          <span className="text-xs font-mono-nums font-bold text-emerald-300 shrink-0">
                            100% ثابت
                          </span>
                        </div>

                        <div className="grid grid-cols-5 gap-2 text-center">
                          {[
                            '1. حميد عداعد',
                            '2. محصل 2',
                            '3. محصل 3',
                            '4. محصل 4',
                            '5. محصل 5',
                          ].map((name, idx) => (
                            <div
                              key={name}
                              className={`rounded-xl p-2.5 border transition-transform ${
                                idx === 0
                                  ? 'bg-emerald-500/25 border-emerald-400/50 scale-[1.03]'
                                  : 'bg-white/5 border-white/10'
                              }`}
                            >
                              <Users className="w-4 h-4 mx-auto text-emerald-300 mb-1" />
                              <div className="text-[10px] sm:text-[11px] font-bold text-white truncate">
                                {name}
                              </div>
                              <div className="text-[10px] font-mono-nums text-emerald-200/80 mt-0.5">
                                {idx === 0 ? '42 مشترك' : `${28 + idx * 3} مشترك`}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {sceneIndex === 1 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                        <div className="rounded-2xl bg-slate-950/80 border border-emerald-400/35 p-4 relative overflow-hidden">
                          <div className="text-[11px] text-slate-400 mb-2 flex items-center justify-between">
                            <span>عداد ثلاثي الأطوار</span>
                            <span className="text-emerald-300 font-semibold">فلاش تلقائي</span>
                          </div>
                          <div className="rounded-xl bg-[#d6dfd2] text-slate-900 p-3 font-mono-nums relative overflow-hidden">
                            <div className="text-2xl font-extrabold tracking-wider flex items-baseline justify-between">
                              <span>14592.6</span>
                              <span className="text-xs font-bold">kWh</span>
                            </div>
                            <div className="text-xs font-bold text-slate-600 mt-1 border-t border-slate-900/15 pt-1 line-through opacity-65">
                              U: 400V · I: 5.12A · 1.24 kW
                            </div>
                            <div
                              aria-hidden="true"
                              className="animate-guide-scan absolute inset-x-0 top-1/2 h-0.5 bg-emerald-500 shadow-[0_0_12px_rgba(16,185,129,0.9)]"
                            />
                          </div>
                          <div className="mt-2.5 flex items-center justify-between text-[11px]">
                            <span className="text-emerald-300 font-bold">
                              تصوير واضح · مقارنة بالعين
                            </span>
                            <span className="font-mono-nums text-white font-bold">قراءة واضحة</span>
                          </div>
                        </div>

                        <div className="rounded-2xl bg-white/10 border border-white/15 p-4 space-y-2.5">
                          <div className="text-xs text-emerald-200 font-bold">
                            القراءة المعتمدة (kWh)
                          </div>
                          <div className="text-3xl font-extrabold font-mono-nums text-white">
                            14592 <span className="text-sm font-bold text-emerald-300">kWh</span>
                          </div>
                          <div className="text-[11px] text-slate-200 leading-relaxed">
                            تجاهل الكسر (.6) وسطْر الفولت والأمبير. لا يُحفظ إلا بضغطة المحصّل:
                          </div>
                          <div className="flex items-center gap-2 pt-1">
                            <span className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-extrabold">
                              اعتماد
                            </span>
                            <span className="px-3 py-1.5 rounded-lg bg-white/15 text-white text-xs font-bold">
                              تعديل يدوي
                            </span>
                          </div>
                        </div>
                      </div>
                    )}

                    {sceneIndex === 2 && (
                      <div className="space-y-4">
                        <div className="grid grid-cols-3 gap-2.5 text-center">
                          <div className="rounded-xl bg-white/10 border border-white/15 p-3">
                            <div className="text-[11px] text-slate-300">فاتورة الدورة (ثابتة)</div>
                            <div className="text-lg sm:text-xl font-extrabold font-mono-nums text-white mt-1">
                              28,700 ر.ي
                            </div>
                          </div>
                          <div className="rounded-xl bg-amber-500/20 border border-amber-400/40 p-3">
                            <div className="text-[11px] text-amber-200">المتأخرات القديمة</div>
                            <div className="text-lg sm:text-xl font-extrabold font-mono-nums text-amber-100 mt-1">
                              4,500 ر.ي
                            </div>
                          </div>
                          <div className="rounded-xl bg-emerald-500/20 border border-emerald-400/40 p-3">
                            <div className="text-[11px] text-emerald-200">سند قبض مستلم</div>
                            <div className="text-lg sm:text-xl font-extrabold font-mono-nums text-emerald-200 mt-1">
                              15,000 ر.ي
                            </div>
                          </div>
                        </div>

                        <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 flex items-center justify-between gap-3 overflow-hidden">
                          <div className="text-xs font-bold text-white shrink-0">
                            سند المحصّل (أوفلاين)
                          </div>
                          <div className="flex-1 h-px bg-white/20 relative">
                            <div className="animate-guide-packet absolute -top-2 right-0 px-2 py-0.5 rounded bg-emerald-500 text-[10px] font-bold text-white whitespace-nowrap">
                              دفعة 20 سجل
                            </div>
                          </div>
                          <div className="text-xs font-bold text-emerald-300 shrink-0">
                            تزامن فوري للمحاسب والمدير
                          </div>
                        </div>
                      </div>
                    )}

                    {sceneIndex === 3 && (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {[
                            { title: '1. محصل حميد عداعد', val: '185,000' },
                            { title: '2–5. المحصلون الـ 4', val: '412,000' },
                            { title: '6. حامد الردمي - محاسب / مكتب', val: '95,000' },
                            { title: '7. الإجمالي الكلي', val: '692,000', hi: true },
                          ].map((c) => (
                            <div
                              key={c.title}
                              className={`rounded-xl p-3 border ${
                                c.hi
                                  ? 'bg-emerald-600 border-emerald-400 text-white'
                                  : 'bg-white/10 border-white/15 text-white'
                              }`}
                            >
                              <div className="text-[10px] opacity-85 truncate">{c.title}</div>
                              <div className="text-base sm:text-lg font-extrabold font-mono-nums mt-1">
                                {c.val}
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="font-bold text-white">
                            دفتر #4000 محي الدين · رصيد دائن: 520 ر.ي
                          </div>
                          <div className="text-amber-300 font-bold">
                            الحذف ممنوع · التصحيح بالقيد العكسي فقط
                          </div>
                        </div>
                      </div>
                    )}

                    {sceneIndex === 4 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                        <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 space-y-2">
                          <div className="text-xs font-bold text-rose-300 flex items-center justify-between">
                            <span>جدول الفاقد (حارة السلام · 1-15)</span>
                            <span className="font-mono-nums">23.0% حرج</span>
                          </div>
                          <div className="h-2.5 rounded-full bg-white/10 overflow-hidden">
                            <div className="h-full w-[77%] bg-emerald-400" />
                          </div>
                          <div className="text-[11px] text-slate-200 font-mono-nums">
                            حصة المولد: 5,000 · المباع: 3,850 · الفاقد: 1,150 ك.و.س
                          </div>
                          <div className="text-[11px] text-amber-200">
                            ترتفع للأعلى تلقائياً لتجاوزها حد 20%
                          </div>
                        </div>

                        <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 space-y-2">
                          <div className="text-xs font-bold text-emerald-300">
                            الفصل المالي (3 وحدات مستقلة)
                          </div>
                          <div className="space-y-1 text-xs font-mono-nums">
                            <div className="flex justify-between">
                              <span className="text-slate-300">1. وحدة الإيرادات:</span>
                              <span className="font-bold text-white">3,450,000 ر.ي</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-slate-300">2. الديزل والمصاريف:</span>
                              <span className="font-bold text-amber-300">2,170,000 ر.ي</span>
                            </div>
                            <div className="flex justify-between border-t border-white/15 pt-1">
                              <span className="text-emerald-200 font-bold">3. صافي الربح:</span>
                              <span className="font-extrabold text-emerald-300">1,280,000 ر.ي</span>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Smooth Progress Timeline Bar */}
                  <div className="space-y-2 pt-2">
                    <div className="grid grid-cols-5 gap-1.5">
                      {GUIDE_SCENES.map((s, idx) => {
                        const fillScale =
                          idx < sceneIndex ? 1 : idx === sceneIndex ? sceneProgress : 0;
                        return (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => handleSelectScene(idx)}
                            aria-label={`الانتقال إلى المشهد ${idx + 1}: ${s.title}`}
                            className="group py-1.5 text-right cursor-pointer"
                          >
                            <div className="h-1.5 rounded-full bg-white/15 overflow-hidden">
                              <div
                                className="h-full w-full bg-emerald-400 origin-right transition-none"
                                style={{ transform: `scaleX(${fillScale})` }}
                              />
                            </div>
                            <div
                              className={`text-[10px] mt-1 truncate font-bold ${
                                idx === sceneIndex
                                  ? 'text-emerald-300'
                                  : 'text-slate-400 group-hover:text-white'
                              }`}
                            >
                              {idx + 1}. {s.roleLabel}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Narration & Controls Deck (5 cols) */}
                <div className="lg:col-span-5 bg-white text-slate-900 p-5 sm:p-7 flex flex-col justify-between gap-5">
                  <div className="space-y-4">
                    <div>
                      <div className="text-xs font-bold text-teal-700">
                        المشهد {currentScene.id} · {currentScene.roleLabel}
                      </div>
                      <h3 className="text-lg sm:text-xl font-extrabold text-slate-900 mt-1">
                        {currentScene.title}
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5">{currentScene.subtitle}</p>
                    </div>

                    <p className="text-sm text-slate-700 leading-relaxed bg-slate-50 border border-slate-200 rounded-2xl p-4">
                      {currentScene.narration}
                    </p>

                    <div className="space-y-2">
                      <div className="text-xs font-extrabold text-slate-800">
                        ضوابط هذا المشهد في النظام:
                      </div>
                      <ul className="space-y-1.5">
                        {currentScene.keyRules.map((rule) => (
                          <li
                            key={rule}
                            className="flex items-start gap-2 text-xs text-slate-700 leading-relaxed"
                          >
                            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {/* Video Player Controls */}
                  <div className="pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          handleSelectScene(
                            (sceneIndex - 1 + GUIDE_SCENES.length) % GUIDE_SCENES.length,
                          )
                        }
                        aria-label="المشهد السابق"
                        className="w-10 h-10 rounded-xl border border-slate-200 hover:bg-slate-100 inline-flex items-center justify-center text-slate-700 cursor-pointer"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setIsPlaying((p) => !p)}
                        className="min-h-[40px] px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-extrabold inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
                      >
                        {isPlaying ? (
                          <>
                            <Pause className="w-4 h-4" />
                            <span>إيقاف مؤقت</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-4 h-4" />
                            <span>تشغيل العرض</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          handleSelectScene((sceneIndex + 1) % GUIDE_SCENES.length)
                        }
                        aria-label="المشهد التالي"
                        className="w-10 h-10 rounded-xl border border-slate-200 hover:bg-slate-100 inline-flex items-center justify-center text-slate-700 cursor-pointer"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPlaybackSpeed((s) => (s === 1 ? 1.5 : 1))}
                        className="min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-100 text-xs font-mono-nums font-bold text-slate-700 cursor-pointer"
                      >
                        {playbackSpeed}x
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          handleSelectScene(0);
                          setIsPlaying(true);
                        }}
                        aria-label="إعادة التشغيل من البداية"
                        className="w-10 h-10 rounded-xl border border-slate-200 hover:bg-slate-100 inline-flex items-center justify-center text-slate-700 cursor-pointer"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* ==========================================================
              SECTION 2: REAL DASHBOARD SCREENSHOTS (COLLECTOR / MANAGER / ACCOUNTANT PC)
             ========================================================== */}
          <section id="guide-section-screens" className="scroll-mt-24 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
              <div>
                <h2 className="text-lg sm:text-2xl font-extrabold text-slate-900">
                  02. لقطات حقيقية من داخل لوحات النظام
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                  صور حقيقية توضّح شاشات المحصّل الميداني ومدير المحطة، ولوحة المحاسب المصممة للعمل بشكل كامل على جهاز الكمبيوتر
                </p>
              </div>
            </div>

            {/* Highlight banner for Accountant Desktop PC requirement */}
            <div className="rounded-2xl border border-teal-200 bg-teal-50/70 px-4 py-3 flex items-start sm:items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-teal-700 text-white inline-flex items-center justify-center shrink-0">
                <Monitor className="w-5 h-5" />
              </div>
              <div className="text-xs sm:text-sm text-slate-800 leading-relaxed">
                <span className="font-extrabold text-teal-900">ملاحظة تشغيل لوحة المحاسب: </span>
                تم تصميم لوحة المحاسب لتعمل بشكل كامل على <span className="font-extrabold text-slate-900">جهاز الكمبيوتر</span> (شريط جانبي ثابت وعرض مكتبي من عمودين للكشوفات وسجل السندات والدفتر المحاسبي دون الحاجة للتمرير الطولي).
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              {DASHBOARD_SCREENSHOTS.map((shot) => (
                <article
                  key={shot.id}
                  className="bg-white border border-slate-200 rounded-3xl overflow-hidden shadow-sm flex flex-col"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedShot(shot)}
                    className="block w-full bg-slate-100 border-b border-slate-200 overflow-hidden cursor-pointer group focus:outline-none"
                    title="اضغط لتكبير الصورة"
                  >
                    <div className="aspect-[16/10] w-full overflow-hidden">
                      <img
                        src={shot.imageSrc}
                        alt={shot.imageAlt}
                        loading="lazy"
                        className="w-full h-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.02]"
                      />
                    </div>
                  </button>

                  <div className="p-4 sm:p-5 flex-1 flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs font-bold">
                        <span className="text-teal-800">{shot.roleLabel}</span>
                        <span className="inline-flex items-center gap-1 text-slate-500">
                          {shot.isDesktop ? (
                            <Monitor className="w-3.5 h-3.5 text-teal-700" />
                          ) : (
                            <Smartphone className="w-3.5 h-3.5 text-slate-500" />
                          )}
                          <span>{shot.deviceLabel}</span>
                        </span>
                      </div>
                      <h3 className="text-sm sm:text-base font-extrabold text-slate-900 leading-snug">
                        {shot.title}
                      </h3>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        {shot.description}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => setExpandedShot(shot)}
                      className="text-xs font-extrabold text-teal-800 hover:text-teal-950 self-start cursor-pointer"
                    >
                      عرض الصورة بالحجم الكامل ←
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>

          {/* ==========================================================
              SECTION 3: REAL INTERACTIVE SIMULATION FOR ALL 3 ROLES
             ========================================================== */}
          <section id="guide-section-sim" className="scroll-mt-24 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
              <div>
                <h2 className="text-lg sm:text-2xl font-extrabold text-slate-900">
                  03. المحاكاة التفاعلية المضبوطة (جرّب العمل بنفسك)
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                  بيئة تدريب حية تطبق المعادلات والقواعد الفعلية لكل دور قبل الدخول الفعلي
                </p>
              </div>

              <div className="inline-flex items-center gap-1 p-1 bg-slate-200/75 rounded-xl self-start">
                {(
                  [
                    { id: 'collector', label: 'محاكاة المحصّل' },
                    { id: 'accountant', label: 'محاكاة المحاسب' },
                    { id: 'manager', label: 'محاكاة المدير' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setSimRole(tab.id)}
                    className={`min-h-[38px] px-3.5 py-1.5 text-xs font-extrabold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      simRole === tab.id
                        ? 'bg-white text-teal-800 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Role 1: Collector Interactive Simulator */}
            {simRole === 'collector' && (
              <div className="bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 space-y-6">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  {/* Controls */}
                  <div className="lg:col-span-5 space-y-4">
                    <div className="space-y-2">
                      <div className="text-xs font-extrabold text-slate-800">
                        1. اختر نوع العداد في اليمن:
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                        {SIM_METERS.map((m, i) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setSimMeterIdx(i);
                              setSimApprovedAction(null);
                            }}
                            className={`px-2.5 py-2 text-xs font-bold rounded-xl border text-center cursor-pointer transition-colors ${
                              simMeterIdx === i
                                ? 'bg-teal-700 text-white border-teal-700'
                                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-extrabold text-slate-800">
                        2. وضوح صورة العداد:
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        {[
                          { id: 'high', label: 'واضحة ومقروءة' },
                          { id: 'low', label: 'تحتاج مراجعة بالعين' },
                          { id: 'blur', label: 'طافية / مائلة' },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              setSimConfidenceMode(opt.id as 'high' | 'low' | 'blur');
                              setSimApprovedAction(null);
                            }}
                            className={`px-2 py-2 text-xs font-bold rounded-xl border cursor-pointer ${
                              simConfidenceMode === opt.id
                                ? 'bg-slate-900 text-white border-slate-900'
                                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-extrabold text-slate-800">
                        3. حالة القراءة الميدانية:
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {[
                          { id: 'normal', label: 'قراءة طبيعية' },
                          { id: 'closed_zero', label: 'مساوية (بيت مغلق)' },
                          { id: 'manual_edit', label: 'تعديل يدوي +18' },
                          { id: 'lower_replaced', label: 'أقل (تغيير عداد)' },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              setSimReadingCase(
                                opt.id as
                                  | 'normal'
                                  | 'closed_zero'
                                  | 'manual_edit'
                                  | 'lower_replaced',
                              );
                              setSimApprovedAction(null);
                            }}
                            className={`px-2.5 py-2 text-xs font-bold rounded-xl border cursor-pointer ${
                              simReadingCase === opt.id
                                ? 'bg-teal-50 text-teal-900 border-teal-600'
                                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="sim-collector-pay"
                        className="block text-xs font-extrabold text-slate-800"
                      >
                        4. مبلغ السداد المستلم من المشترك (ر.ي):
                      </label>
                      <input
                        id="sim-collector-pay"
                        type="number"
                        min={0}
                        step={500}
                        dir="ltr"
                        value={simCollectorPayment}
                        onChange={(e) => setSimCollectorPayment(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-mono-nums font-bold text-slate-900 bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                      />
                    </div>
                  </div>

                  {/* Live Eye-Comparison & Calculation Output */}
                  <div className="lg:col-span-7 space-y-4">
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
                          <Camera className="w-4 h-4 text-teal-700" />
                          <span>شاشة العداد للمقارنة بالعين ({simMeter.label})</span>
                        </span>
                        <span className="text-xs font-mono-nums font-bold text-slate-600">
                          الحالة:{' '}
                          {simConfidenceMode === 'high'
                            ? 'صورة واضحة'
                            : simConfidenceMode === 'low'
                              ? 'تحتاج مراجعة'
                              : 'غير واضحة'}{' '}
                          · السعر: {simKwhPrice} ر.ي/ك.و.س
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-stretch">
                        {/* Meter Screen Mockup */}
                        <div className="rounded-xl bg-slate-900 text-white p-3.5 flex flex-col justify-between space-y-2">
                          <div className="text-[11px] text-slate-300">{simMeter.accentLabel}</div>
                          <div
                            className={`rounded-lg p-3 font-mono-nums ${
                              simMeter.id === 'LED'
                                ? 'bg-rose-950 text-rose-400 border border-rose-700/60'
                                : simMeter.id === 'SMART'
                                  ? 'bg-sky-950 text-sky-200 border border-sky-700/60'
                                  : 'bg-[#d9e2d5] text-slate-900'
                            } ${simConfidenceMode === 'blur' ? 'blur-[2px] opacity-60' : ''}`}
                          >
                            <div className="text-xl font-extrabold">{simMeter.screenLine1}</div>
                            {simMeter.screenLine2 && (
                              <div className="text-[11px] font-bold opacity-75 mt-1">
                                {simMeter.screenLine2}
                              </div>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            متجاهَل: {simMeter.ignoredText}
                          </div>
                        </div>

                        {/* Proposed Action */}
                        <div className="rounded-xl bg-white border border-slate-200 p-3.5 flex flex-col justify-between space-y-2.5">
                          {simConfidenceMode === 'blur' ? (
                            <div className="text-xs font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3 leading-relaxed">
                              غير واضح، أعد التصوير — النظام لا يخمن أبداً عند انعكاس الضوء أو انطفاء الشاشة.
                            </div>
                          ) : (
                            <>
                              {simConfidenceMode === 'low' && (
                                <div className="flex items-center gap-1.5 text-xs font-extrabold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                                  <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
                                  <span>راجع الصورة بعينك قبل الاعتماد</span>
                                </div>
                              )}
                              <div className="grid grid-cols-2 gap-2 text-xs">
                                <div>
                                  <div className="text-slate-500">القراءة السابقة</div>
                                  <div className="font-mono-nums font-extrabold text-slate-900 text-base">
                                    {simMeter.prevReading}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-slate-500">المقترحة / المعتمدة</div>
                                  <div className="font-mono-nums font-extrabold text-teal-700 text-base">
                                    {simEffectiveCurrentReading} kWh
                                  </div>
                                </div>
                              </div>
                              <div className="text-[11px] text-slate-600">
                                {simReadingCase === 'closed_zero' &&
                                  'تُعتمد تلقائياً كـ «استهلاك صفر - بيت مغلق».'}
                                {simReadingCase === 'manual_edit' &&
                                  'توثيق الرقم الأصلي والمعدّل وإرسال إشعار فوري للمدير.'}
                                {simReadingCase === 'lower_replaced' &&
                                  'توقف وتطلب سبب النقص + صورة العداد الجديد لموافقة المدير.'}
                                {simReadingCase === 'normal' &&
                                  `الاستهلاك المحسوب: ${simConsumptionKwh} ك.و.س`}
                              </div>
                            </>
                          )}

                          <div className="flex flex-wrap gap-1.5 pt-1">
                            <button
                              type="button"
                              disabled={simConfidenceMode === 'blur'}
                              onClick={() => setSimApprovedAction('APPROVED')}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-extrabold cursor-pointer"
                            >
                              اعتماد
                            </button>
                            <button
                              type="button"
                              disabled={simConfidenceMode === 'blur'}
                              onClick={() => setSimApprovedAction('EDITED')}
                              className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:bg-slate-300 text-white text-xs font-extrabold cursor-pointer"
                            >
                              تعديل يدوي
                            </button>
                            <button
                              type="button"
                              onClick={() => setSimApprovedAction('RETAKE')}
                              className="px-3 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-bold cursor-pointer"
                            >
                              أعد التصوير
                            </button>
                          </div>
                        </div>
                      </div>

                      {simApprovedAction && (
                        <div className="text-xs font-bold text-teal-900 bg-teal-50 border border-teal-200 rounded-xl px-3.5 py-2.5">
                          حالة القرار المسجّل: {simApprovedAction} · القراءة النهائية:{' '}
                          <span className="font-mono-nums">{simEffectiveCurrentReading} kWh</span>
                        </div>
                      )}
                    </div>

                    {/* Immutable Invoice & Arrears Split Breakdown */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                      <div className="rounded-xl border border-slate-200 p-3">
                        <div className="text-slate-500">فاتورة الدورة (ثابتة)</div>
                        <div className="text-base font-extrabold font-mono-nums text-slate-900 mt-1">
                          {simFixedBillYer.toLocaleString()} ر.ي
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                          لا تتغير بعد السداد
                        </div>
                      </div>
                      <div className="rounded-xl border border-slate-200 p-3">
                        <div className="text-slate-500">تحصيل قديمة / دورة</div>
                        <div className="text-sm font-extrabold font-mono-nums text-teal-700 mt-1">
                          {simPaidToOldYer.toLocaleString()} / {simPaidToCurrentYer.toLocaleString()}
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">مفصولان بدقة</div>
                      </div>
                      <div className="rounded-xl border border-slate-200 p-3">
                        <div className="text-slate-500">متأخرات متبقية</div>
                        <div className="text-base font-extrabold font-mono-nums text-rose-700 mt-1">
                          {(simRemainingOldYer + simRemainingCurrentYer).toLocaleString()} ر.ي
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5 font-mono-nums">
                          حالية {simRemainingCurrentYer.toLocaleString()} · قديمة{' '}
                          {simRemainingOldYer.toLocaleString()}
                        </div>
                      </div>
                      <div className="rounded-xl border border-slate-200 p-3">
                        <div className="text-slate-500">فائض (رصيد دائن)</div>
                        <div className="text-base font-extrabold font-mono-nums text-emerald-700 mt-1">
                          {simSurplusCreditYer.toLocaleString()} ر.ي
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                          يُرحّل للمشترك
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Role 2: Accountant Interactive Simulator */}
            {simRole === 'accountant' && (
              <div className="bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 space-y-5">
                {/* Live 7 Cards */}
                <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2.5">
                  {simSlotLabels.map((lbl, idx) => (
                    <div
                      key={lbl}
                      className={`rounded-xl border p-3 ${
                        idx === 0
                          ? 'bg-teal-50/80 border-teal-300'
                          : idx === 5
                            ? 'bg-sky-50/70 border-sky-200'
                            : 'bg-slate-50 border-slate-200'
                      }`}
                    >
                      <div className="text-[11px] font-bold text-slate-700 truncate">{lbl}</div>
                      <div className="text-base font-extrabold font-mono-nums text-slate-900 mt-1">
                        {simSlotTotals.totals[idx].toLocaleString()}
                      </div>
                      {idx === 5 && (
                        <div className="text-[10px] text-sky-800 font-mono-nums mt-0.5">
                          محافظ: {simSlotTotals.walletsTotal.toLocaleString()}
                        </div>
                      )}
                    </div>
                  ))}
                  <div className="rounded-xl bg-emerald-600 text-white border border-emerald-700 p-3 col-span-2 md:col-span-1">
                    <div className="text-[11px] font-bold text-emerald-100 truncate">
                      7. الإجمالي الكلي
                    </div>
                    <div className="text-lg font-extrabold font-mono-nums mt-1">
                      {simSlotTotals.grandTotal.toLocaleString()}
                    </div>
                    <div className="text-[10px] text-emerald-100">5 محصلين + حامد الردمي (مكتب)</div>
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                  {/* Add Receipt Sim */}
                  <div className="lg:col-span-4 rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                    <div className="text-xs font-extrabold text-slate-900">
                      تجربة تسجيل سند فوري (بدون تكرار)
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="sim-acc-slot"
                        className="block text-[11px] font-bold text-slate-600"
                      >
                        المُسجِّل (المحصّل أو المحاسب)
                      </label>
                      <select
                        id="sim-acc-slot"
                        value={simNewSlot}
                        onChange={(e) => setSimNewSlot(Number(e.target.value))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold"
                      >
                        {simSlotLabels.map((lbl, idx) => (
                          <option key={lbl} value={idx}>
                            {lbl}
                          </option>
                        ))}
                      </select>
                    </div>

                    {simNewSlot === 5 && (
                      <div className="space-y-1">
                        <label
                          htmlFor="sim-acc-method"
                          className="block text-[11px] font-bold text-slate-600"
                        >
                          وسيلة الدفع
                        </label>
                        <select
                          id="sim-acc-method"
                          value={simNewMethod}
                          onChange={(e) => setSimNewMethod(e.target.value as PaymentMethod)}
                          className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold"
                        >
                          {(['cash', 'jeeb', 'floosak', 'jawali', 'one_cash', 'hawala'] as PaymentMethod[]).map(
                            (m) => (
                              <option key={m} value={m}>
                                {PAYMENT_METHOD_LABELS[m]}
                              </option>
                            ),
                          )}
                        </select>
                      </div>
                    )}

                    <div className="space-y-1">
                      <label
                        htmlFor="sim-acc-amount"
                        className="block text-[11px] font-bold text-slate-600"
                      >
                        المبلغ (ر.ي)
                      </label>
                      <input
                        id="sim-acc-amount"
                        type="number"
                        min={500}
                        step={500}
                        dir="ltr"
                        value={simNewAmount}
                        onChange={(e) => setSimNewAmount(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-mono-nums font-bold"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={handleAddSimReceipt}
                      className="w-full min-h-[40px] px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-extrabold cursor-pointer"
                    >
                      ترحيل سند قبض للوحة فوراً
                    </button>
                  </div>

                  {/* Unified Ledger + Reversal */}
                  <div className="lg:col-span-8 border border-slate-200 rounded-2xl overflow-hidden">
                    <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-slate-800">
                        سجل السندات والدفتر المحاسبي (الحذف ممنوع — التصحيح بالقيد العكسي فقط)
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-right">
                        <thead className="bg-white border-b border-slate-200 text-slate-500">
                          <tr>
                            <th className="py-2.5 px-3 font-bold">السند</th>
                            <th className="py-2.5 px-3 font-bold">المسجّل</th>
                            <th className="py-2.5 px-3 font-bold">المشترك</th>
                            <th className="py-2.5 px-3 font-bold">الوسيلة</th>
                            <th className="py-2.5 px-3 font-bold">المبلغ</th>
                            <th className="py-2.5 px-3 font-bold">إجراء</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {simAccReceipts.map((r) => {
                            const reversed = simAccReceipts.some((x) => x.reversedId === r.id);
                            return (
                              <tr key={r.id} className={r.isReversal ? 'bg-rose-50/60' : ''}>
                                <td className="py-2.5 px-3 font-mono-nums font-bold text-slate-800">
                                  {r.id}
                                </td>
                                <td className="py-2.5 px-3 font-semibold text-slate-700">
                                  {r.collectorLabel}
                                </td>
                                <td className="py-2.5 px-3 text-slate-700">{r.subscriberName}</td>
                                <td className="py-2.5 px-3 text-slate-600">
                                  {PAYMENT_METHOD_LABELS[r.method]}
                                </td>
                                <td
                                  className={`py-2.5 px-3 font-mono-nums font-extrabold ${
                                    r.amountYer < 0 ? 'text-rose-700' : 'text-emerald-700'
                                  }`}
                                >
                                  {r.amountYer.toLocaleString()} ر.ي
                                </td>
                                <td className="py-2.5 px-3">
                                  {r.isReversal ? (
                                    <span className="text-[11px] font-bold text-rose-700">
                                      قيد عكسي
                                    </span>
                                  ) : reversed ? (
                                    <span className="text-[11px] font-bold text-slate-400">
                                      معكوس
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => handleReverseSimReceipt(r)}
                                      className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 text-[11px] font-bold cursor-pointer"
                                    >
                                      قيد عكسي
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Role 3: Manager Interactive Simulator */}
            {simRole === 'manager' && (
              <div className="bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Zone Cycle Loss Simulator */}
                <div className="rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-2">
                      <Gauge className="w-4 h-4 text-teal-700" />
                      <span>محاكي الفاقد حسب الحارة والدورة</span>
                    </h3>
                    <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg text-[11px] font-bold">
                      {(['1-15', '16-30', '1-30'] as const).map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setSimLossCycle(c)}
                          className={`px-2 py-1 rounded-md cursor-pointer ${
                            simLossCycle === c ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600'
                          }`}
                        >
                          {c}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-3 text-xs">
                    <div>
                      <div className="flex justify-between font-bold mb-1">
                        <span>حصة المولد ({simLossCycle}):</span>
                        <span className="font-mono-nums text-slate-900">
                          {simGenShareKwh.toLocaleString()} ك.و.س
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={8000}
                        step={100}
                        value={simGenShareKwh}
                        onChange={(e) => setSimGenShareKwh(Number(e.target.value))}
                        className="w-full accent-teal-700"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between font-bold mb-1">
                        <span>إجمالي المباع ({simLossCycle === '1-30' ? 'شهري' : 'نصف شهري'}):</span>
                        <span className="font-mono-nums text-slate-900">
                          {simSoldKwh.toLocaleString()} ك.و.س
                        </span>
                      </div>
                      <input
                        type="range"
                        min={500}
                        max={7500}
                        step={50}
                        value={simSoldKwh}
                        onChange={(e) => setSimSoldKwh(Number(e.target.value))}
                        className="w-full accent-emerald-600"
                      />
                    </div>
                  </div>

                  <div
                    className={`rounded-xl p-3.5 border text-xs space-y-1.5 ${
                      simLossPct === null
                        ? 'bg-slate-50 border-slate-200'
                        : simLossCritical
                          ? 'bg-rose-50 border-rose-300'
                          : simLossNormal
                            ? 'bg-emerald-50 border-emerald-300'
                            : 'bg-amber-50 border-amber-300'
                    }`}
                  >
                    <div className="flex items-center justify-between font-extrabold">
                      <span>الفاقد = حصة المولد − المباع</span>
                      <span className="font-mono-nums text-base">
                        {simLossPct === null
                          ? '—'
                          : `${simLossKwh.toLocaleString()} ك.و.س (${simLossPct.toFixed(1)}%)`}
                      </span>
                    </div>
                    <div className="font-semibold text-slate-700">
                      {simLossPct === null && 'إذا حصة المولد = 0 يظهر — ولا يُحسب الفاقد.'}
                      {simLossCritical &&
                        'حالة حرجة (> 20%): ترتفع هذه الحارة لأعلى الجدول تلقائياً وتنبه المدير.'}
                      {simLossNormal && 'ضمن المعدل الطبيعي للفاقد (10% إلى 15%).'}
                      {simLossPct !== null && !simLossCritical && !simLossNormal && (
                        <span>
                          {simLossPct < 10
                            ? 'فاقد منخفض (< 10%) — كفاءة ممتازة.'
                            : 'فوق الطبيعي (15%–20%) — يوصى بالمراجعة.'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Independent Units: Revenue vs Diesel vs Net Profit */}
                <div className="rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-2">
                      <Fuel className="w-4 h-4 text-amber-600" />
                      <span>محاكي فصل الإيراد عن الديزل والأرباح</span>
                    </h3>
                    <button
                      type="button"
                      onClick={() => setSimDieselRecorded((v) => !v)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer border ${
                        simDieselRecorded
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-amber-50 text-amber-900 border-amber-300'
                      }`}
                    >
                      {simDieselRecorded ? 'تم تسجيل ديزل: نعم' : 'لم يُسجل ديزل بعد'}
                    </button>
                  </div>

                  {simDieselRecorded && (
                    <div className="grid grid-cols-3 gap-2 text-xs">
                      <div>
                        <label
                          htmlFor="sim-diesel-liters"
                          className="block font-bold text-slate-600 mb-1"
                        >
                          لترات الديزل
                        </label>
                        <input
                          id="sim-diesel-liters"
                          type="number"
                          min={0}
                          dir="ltr"
                          value={simDieselLiters}
                          onChange={(e) => setSimDieselLiters(Number(e.target.value) || 0)}
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-mono-nums font-bold"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="sim-diesel-price"
                          className="block font-bold text-slate-600 mb-1"
                        >
                          سعر اللتر
                        </label>
                        <input
                          id="sim-diesel-price"
                          type="number"
                          min={0}
                          dir="ltr"
                          value={simDieselPricePerLiter}
                          onChange={(e) =>
                            setSimDieselPricePerLiter(Number(e.target.value) || 0)
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-mono-nums font-bold"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="sim-other-exp"
                          className="block font-bold text-slate-600 mb-1"
                        >
                          مصاريف ورواتب
                        </label>
                        <input
                          id="sim-other-exp"
                          type="number"
                          min={0}
                          dir="ltr"
                          value={simOtherExpensesYer}
                          onChange={(e) =>
                            setSimOtherExpensesYer(Number(e.target.value) || 0)
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-mono-nums font-bold"
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-2 text-xs">
                    <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 flex justify-between items-center">
                      <span className="font-bold text-slate-700">
                        1. وحدة الإيرادات المستقلة (فواتير + سندات):
                      </span>
                      <span className="font-mono-nums font-extrabold text-teal-800">
                        {simRevenueYer.toLocaleString()} ر.ي
                      </span>
                    </div>

                    <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 flex justify-between items-center">
                      <span className="font-bold text-slate-700">
                        2. وحدة الديزل والمصاريف المستقلة:
                      </span>
                      <span className="font-mono-nums font-extrabold text-amber-800">
                        {simDieselRecorded
                          ? `${simTotalCostYer.toLocaleString()} ر.ي`
                          : 'لم يسجل ديزل بعد'}
                      </span>
                    </div>

                    {!simDieselRecorded ? (
                      <div className="rounded-xl bg-amber-50 border border-amber-300 p-3 flex items-center gap-2 text-amber-900 font-bold">
                        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                        <span>
                          لم يسجل ديزل بعد — يتم عرض الإيرادات فقط (ممنوع إظهار ربح 100% وهمي).
                        </span>
                      </div>
                    ) : (
                      <div className="rounded-xl bg-emerald-600 text-white p-3 flex justify-between items-center">
                        <span className="font-extrabold">
                          3. وحدة صافي الربح = الإيرادات − (الديزل + المصاريف):
                        </span>
                        <span className="font-mono-nums text-base font-extrabold">
                          {simNetProfitYer.toLocaleString()} ر.ي
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* ==========================================================
              SECTION 4: COMPLETE DUTIES & OBLIGATIONS (ZERO OMISSIONS)
             ========================================================== */}
          <section id="guide-section-duties" className="scroll-mt-24 space-y-5">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div>
                <h2 className="text-lg sm:text-2xl font-extrabold text-slate-900">
                  04. المهام والواجبات الكاملة لكل مستخدم (بدون نقص)
                </h2>
                <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
                  قائمة تفصيلية شاملة لجميع مهام المحصّل والمحاسب ومدير المحطة — اضغط على أي مهمة لتأكيد مراجعتها ({checkedCount} / {totalDutiesCount})
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={dutiesSearch}
                    onChange={(e) => setDutiesSearch(e.target.value)}
                    placeholder="بحث في المهام..."
                    className="pr-9 pl-3 py-2 text-xs font-bold bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600 w-48 sm:w-56"
                  />
                </div>
              </div>
            </div>

            {/* Role Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1.5 p-1 bg-slate-200/70 rounded-xl w-fit">
              {(
                [
                  { id: 'all', label: `جميع الأدوار (${totalDutiesCount})` },
                  {
                    id: 'collector',
                    label: `المحصّل (${ROLE_DUTIES.collector.duties.length})`,
                  },
                  {
                    id: 'accountant',
                    label: `المحاسب (${ROLE_DUTIES.accountant.duties.length})`,
                  },
                  {
                    id: 'manager',
                    label: `مدير المحطة (${ROLE_DUTIES.manager.duties.length})`,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDutiesRole(tab.id)}
                  className={`min-h-[38px] px-3.5 py-1.5 text-xs font-extrabold rounded-lg whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    dutiesRole === tab.id
                      ? 'bg-white text-teal-800 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="space-y-6">
              {visibleDutyGroups.map((group) => (
                <div
                  key={group.roleId}
                  className="bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 space-y-4"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-base sm:text-lg font-extrabold text-slate-900">
                          {group.name}
                        </h3>
                        <span className="text-xs font-mono-nums font-bold text-slate-500">
                          · كود الدخول {group.codePrefix}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 mt-1">{group.summary}</p>
                    </div>
                    <span className="text-xs font-mono-nums font-bold text-teal-800 shrink-0">
                      {group.duties.length} مهام أساسية
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {group.duties.map((duty, idx) => {
                      const isDone = Boolean(checkedDuties[duty.id]);
                      return (
                        <button
                          key={duty.id}
                          type="button"
                          onClick={() => toggleDutyCheck(duty.id)}
                          className={`text-right rounded-2xl border p-4 transition-colors flex items-start gap-3 cursor-pointer ${
                            isDone
                              ? 'bg-emerald-50/70 border-emerald-300'
                              : 'bg-slate-50/60 border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <div
                            className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 mt-0.5 text-xs font-mono-nums font-bold ${
                              isDone
                                ? 'bg-emerald-600 border-emerald-600 text-white'
                                : 'bg-white border-slate-300 text-slate-600'
                            }`}
                          >
                            {isDone ? '✓' : idx + 1}
                          </div>
                          <div className="space-y-1 min-w-0">
                            <div className="text-[11px] font-bold text-teal-700">
                              {duty.category}
                            </div>
                            <div className="text-sm font-extrabold text-slate-900 leading-snug">
                              {duty.title}
                            </div>
                            <p className="text-xs text-slate-600 leading-relaxed">
                              {duty.detail}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Bottom Callout to Start */}
          <section className="rounded-3xl bg-gradient-to-br from-[#041224] via-[#062738] to-[#053328] text-white p-6 sm:p-8 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="space-y-1 text-center sm:text-right">
              <h3 className="text-lg sm:text-xl font-extrabold">
                جاهز لبدء العمل الفعلي في محطتك؟
              </h3>
              <p className="text-xs sm:text-sm text-emerald-100/85">
                انتقل الآن إلى بوابة التفعيل وأدخل كود المدير أو المحصّل أو المحاسب.
              </p>
            </div>
            <button
              type="button"
              onClick={mode === 'modal' && onClose ? onClose : onEnterApp}
              className="min-h-[48px] px-6 py-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold rounded-xl inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <span>{mode === 'modal' ? 'العودة إلى لوحتي' : 'الدخول بكود التفعيل الآن'}</span>
              <ArrowLeft className="w-4 h-4" />
            </button>
          </section>
        </main>
      </div>

      {/* Fullscreen Lightbox for Dashboard Screenshots */}
      {expandedShot && (
        <div
          className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setExpandedShot(null)}
        >
          <div
            className="bg-white rounded-3xl border border-slate-200 max-w-4xl w-full overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-teal-800">
                  {expandedShot.roleLabel} · {expandedShot.deviceLabel}
                </div>
                <div className="text-sm sm:text-base font-extrabold text-slate-900">
                  {expandedShot.title}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setExpandedShot(null)}
                aria-label="إغلاق المعاينة"
                className="w-9 h-9 rounded-xl border border-slate-200 hover:bg-slate-100 inline-flex items-center justify-center text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-slate-100 p-3 sm:p-4 max-h-[75vh] overflow-auto flex items-center justify-center">
              <img
                src={expandedShot.imageSrc}
                alt={expandedShot.imageAlt}
                className="max-w-full max-h-[68vh] rounded-xl border border-slate-200 object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
