// cv-parser.ts
// Pure text parsing for CVs: no network, no database, no secrets.
// Takes the plain text of a CV and returns the fields we can safely guess.

export interface ParsedCv {
  fullName?: string;
  email?: string;
  phone?: string; // digits only, e.g. 923001234567
  skills?: string; // comma separated
}

const NAME_STOP_WORDS = new Set([
  'resume', 'curriculum', 'vitae', 'cv', 'profile', 'contact', 'objective',
  'summary', 'experience', 'education', 'skills', 'personal', 'details',
  'information', 'address', 'email', 'phone', 'mobile', 'about', 'career',
  'declaration', 'references', 'page', 'professional', 'work', 'history',
  'name', 'date', 'birth', 'nationality', 'gender', 'marital', 'status',
  'linkedin', 'portfolio', 'github', 'website', 'job', 'application', 'letter',
  'cover', 'dear', 'sir', 'madam', 'karachi', 'lahore', 'islamabad', 'pakistan',
  'sindh', 'punjab', 'street', 'road', 'block', 'sector', 'town', 'city',
  'university', 'college', 'school', 'institute', 'bachelor', 'master',
  'development', 'executive', 'manager', 'developer', 'designer', 'engineer',
  'officer',
  'assistant', 'intern', 'internship', 'freelancer', 'consultant', 'analyst',
  'specialist', 'coordinator', 'representative', 'sales', 'marketing',
  'graphic', 'web', 'software', 'senior', 'junior', 'fresh', 'graduate',
  'assignment', 'report', 'project', 'thesis', 'final', 'updated', 'new',
  'computer', 'science', 'technology', 'engineering', 'administration',
  'management', 'commerce', 'arts', 'studies', 'languages', 'english', 'urdu',
  'hobbies', 'interests', 'achievements', 'certifications', 'courses',
  'training', 'responsibilities', 'duties', 'strengths', 'objective',
  'reference', 'available', 'upon', 'request', 'basic', 'advanced',
]);

const FILE_NAME_NOISE = new Set([
  'resume', 'cv', 'curriculum', 'vitae', 'updated', 'update', 'new', 'final',
  'latest', 'copy', 'professional', 'simple', 'blue', 'modern', 'premium',
  'for', 'job', 'jobs', 'application', 'docx', 'pdf', 'doc', 'my', 'the',
  'version', 'v', 'sales', 'designer', 'developer', 'manager', 'executive',
  'fresher', 'whatsapp', 'document', 'file', 'scan', 'scanned', 'img',
  'attachment', 'image', 'photo', 'picture', 'screenshot', 'pic', 'jpeg', 'jpg', 'png',
]);

function toTitleCase(value: string): string {
  return value
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function looksLikeName(line: string): string | null {
  const cleaned = line
    .replace(/[^A-Za-z .'\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 5 || cleaned.length > 40) return null;
  if (/\d|@/.test(line)) return null;

  const words = cleaned.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 4) return null;
  if (words.some((w) => w.replace(/[.'\-]/g, '').length < 2)) return null;
  if (words.some((w) => NAME_STOP_WORDS.has(w.toLowerCase().replace(/[.'\-]/g, '')))) return null;

  const isAllCaps = cleaned === cleaned.toUpperCase();
  const isAllLower = cleaned === cleaned.toLowerCase();
  return isAllCaps || isAllLower ? toTitleCase(cleaned) : cleaned;
}

function nameFromText(text: string): string | undefined {
  const labelled = text.match(/(?:^|\n)\s*(?:full\s*)?name\s*[:\-]\s*([A-Za-z][A-Za-z .'\-]{2,40})/i);
  if (labelled) {
    const fromLabel = looksLikeName(labelled[1]);
    if (fromLabel) return fromLabel;
  }

  // Split on line breaks, and also on runs of 2+ spaces in case the PDF
  // text came out as one long line. PDF extraction can reorder multi-column
  // CVs, so rank likely name lines instead of trusting the first match.
  const lines = text
    .split(/\n|\s{2,}/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 60);

  let bestName: string | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const [index, line] of lines.entries()) {
    const found = looksLikeName(line);
    if (!found) continue;

    const cleaned = line.replace(/[^A-Za-z .'\-]/g, ' ').replace(/\s+/g, ' ').trim();
    const isAllCaps = cleaned === cleaned.toUpperCase();
    const isAllLower = cleaned === cleaned.toLowerCase();
    const score = (isAllCaps ? 10 : isAllLower ? -2 : 2) - index * 0.1;
    if (score > bestScore) {
      bestName = found;
      bestScore = score;
    }
  }
  return bestName;
}

function nameFromFileName(fileName: string): string | undefined {
  const withoutExtension = fileName.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  const words = withoutExtension
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-.()]+/g, ' ')
    .replace(/\d+/g, ' ')
    .split(/\s+/)
    .filter((w) => /^[A-Za-z]+$/.test(w))
    .filter((w) => !FILE_NAME_NOISE.has(w.toLowerCase()));

  // A wrong name is worse than no name, so accept only plausible filename tokens.
  if (words.length < 1 || words.length > 4) return undefined;
  if (!words.some((w) => w.length >= 3)) return undefined;
  if (words.some((w) => w.length >= 3 && NAME_STOP_WORDS.has(w.toLowerCase()))) return undefined;
  return toTitleCase(words.join(' '));
}

function extractEmail(text: string): string | undefined {
  const match = text.match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/);
  if (!match) return undefined;
  return match[0].replace(/[.\-]+$/, '').toLowerCase();
}

function extractPhone(text: string): string | undefined {
  // Pakistani mobile numbers: +92 300 1234567, 0300-1234567, 03001234567, 0092...
  const pk = text.match(/(?:\+?\s?92|0092|\b0)[\s\-.()]*3\d{2}[\s\-.()]*\d{7}\b/);
  if (pk) {
    const digits = pk[0].replace(/\D/g, '');
    if (digits.startsWith('0092')) return digits.slice(2);
    if (digits.startsWith('92')) return digits;
    if (digits.startsWith('0')) return `92${digits.slice(1)}`;
  }

  // Generic international number as a fallback.
  const generic = text.match(/\+\d[\d\s\-().]{8,16}\d/);
  if (generic) {
    const digits = generic[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 15) return digits;
  }
  return undefined;
}

// [label shown to HR, regex tested against the CV text]
const SKILL_PATTERNS: Array<[string, RegExp]> = [
  // Sales
  ['Sales', /\bsales\b/gi],
  ['Lead Generation', /\blead\s*generation\b/gi],
  ['Cold Calling', /\bcold\s*call(?:ing)?\b/gi],
  ['Telemarketing', /\btelemarketing\b/gi],
  ['Business Development', /\bbusiness\s*development\b/gi],
  ['CRM', /\bcrm\b/gi],
  ['Negotiation', /\bnegotiat(?:ion|ing)\b/gi],
  ['B2B', /\bb2b\b/gi],
  ['Customer Service', /\bcustomer\s*(?:service|support|care)\b/gi],
  // Accounting / finance
  ['Accounting', /\baccounting\b/gi],
  ['Bookkeeping', /\bbook\s*keeping\b/gi],
  ['QuickBooks', /\bquick\s*books\b/gi],
  ['Tally', /\btally\b/gi],
  ['Taxation', /\btaxation\b/gi],
  ['Financial Reporting', /\bfinancial\s*(?:reporting|statements?)\b/gi],
  ['Accounts Payable', /\baccounts?\s*(?:payable|receivable)\b/gi],
  ['Payroll', /\bpayroll\b/gi],
  // Design
  ['Photoshop', /\bphotoshop\b/gi],
  ['Illustrator', /\billustrator\b/gi],
  ['Figma', /\bfigma\b/gi],
  ['Canva', /\bcanva\b/gi],
  ['Graphic Design', /\bgraphic\s*design(?:ing|er)?\b/gi],
  ['UI/UX', /\bui\s*\/?\s*ux\b/gi],
  ['Adobe XD', /\badobe\s*xd\b/gi],
  ['Video Editing', /\bvideo\s*editing\b/gi],
  ['Premiere Pro', /\bpremiere\b/gi],
  ['After Effects', /\bafter\s*effects\b/gi],
  ['Branding', /\bbranding\b/gi],
  // Development
  ['JavaScript', /\bjava\s*script\b/gi],
  ['TypeScript', /\btype\s*script\b/gi],
  ['React', /\breact(?:\.?js)?\b/gi],
  ['Next.js', /\bnext\.?js\b/gi],
  ['Node.js', /\bnode(?:\.?js)?\b/gi],
  ['Vue', /\bvue(?:\.?js)?\b/gi],
  ['Angular', /\bangular\b/gi],
  ['PHP', /\bphp\b/gi],
  ['Laravel', /\blaravel\b/gi],
  ['WordPress', /\bword\s*press\b/gi],
  ['Shopify', /\bshopify\b/gi],
  ['Python', /\bpython\b/gi],
  ['Django', /\bdjango\b/gi],
  ['Java', /\bjava\b(?!\s*script)/gi],
  ['C#', /\bc#/gi],
  ['.NET', /\.net\b/gi],
  ['Flutter', /\bflutter\b/gi],
  ['HTML', /\bhtml5?\b/gi],
  ['CSS', /\bcss3?\b/gi],
  ['SQL', /\bsql\b/gi],
  ['MySQL', /\bmysql\b/gi],
  ['Git', /\bgit(?:hub)?\b/gi],
  ['REST API', /\brest(?:ful)?\s*api/gi],
  // HR
  ['Recruitment', /\brecruit(?:ment|ing|er)\b/gi],
  ['Talent Acquisition', /\btalent\s*acquisition\b/gi],
  ['HR Operations', /\bhr\s*operations?\b/gi],
  ['Onboarding', /\bonboarding\b/gi],
  ['Employee Relations', /\bemployee\s*relations?\b/gi],
  // General
  ['Microsoft Office', /\b(?:microsoft|ms)\s*office\b/gi],
  ['Excel', /\bexcel\b/gi],
  ['SEO', /\bseo\b/gi],
  ['Digital Marketing', /\bdigital\s*marketing\b/gi],
  ['Social Media', /\bsocial\s*media\b/gi],
  ['Content Writing', /\bcontent\s*writing\b/gi],
  ['Copywriting', /\bcopy\s*writing\b/gi],
  ['Project Management', /\bproject\s*management\b/gi],
  ['Data Entry', /\bdata\s*entry\b/gi],
  ['Communication', /\bcommunication\b/gi],
];

function extractSkills(text: string): string | undefined {
  const scored: Array<[string, number]> = [];
  for (const [label, pattern] of SKILL_PATTERNS) {
    const hits = text.match(pattern);
    if (hits && hits.length > 0) scored.push([label, hits.length]);
  }
  if (scored.length === 0) return undefined;

  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, 8).map(([label]) => label).join(', ');
}

export function parseCvText(rawText: string, fileName: string): ParsedCv {
  const text = (rawText || '').replace(/\r/g, '').slice(0, 30000);
  const result: ParsedCv = {};

  const nameFromBody = text ? nameFromText(text) : undefined;
  const fullName = nameFromBody || nameFromFileName(fileName);
  if (fullName) result.fullName = fullName;

  if (text) {
    const email = extractEmail(text);
    if (email) result.email = email;

    const phone = extractPhone(text);
    if (phone) result.phone = phone;

    const skills = extractSkills(text);
    if (skills) result.skills = skills;
  }

  return result;
}