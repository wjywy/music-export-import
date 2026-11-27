import { PLAYLIST_SOURCE_NAMES } from './platforms';

/**
 * Central SEO configuration.
 *
 * The app is mounted at https://a2a-platform.com/tool/music/ in production.
 * The canonical host is also hardcoded in index.html, public/robots.txt and
 * public/sitemap.xml; change all four together if the deployment moves.
 */

export const SITE_URL = 'https://a2a-platform.com/tool/music/';

export const SITE = {
  name: '渡口 Dukou',
  shortName: '渡口',
  latinName: 'Dukou',
  language: 'zh-CN',
  locale: 'zh_CN',
  title: '渡口 Dukou · 六平台歌单迁移',
  description: `渡口是网页版歌单迁移工具，可读取 ${PLAYLIST_SOURCE_NAMES}的公开歌单。可迁往 QQ 音乐、网易云音乐或 Apple Music。酷狗、汽水和酷我提供账号写入试用，开放状态以迁移面板为准。`,
  themeColor: '#f5f4ed',
} as const;

export const OG_IMAGE_URL = `${SITE_URL}og-image.png`;
export const OG_IMAGE_ALT = '渡口 Dukou · 支持六个平台的公开歌单';
export const ICON_URL = `${SITE_URL}icon-512.png`;

export const ROBOTS_INDEX =
  'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1';
export const ROBOTS_NOINDEX = 'noindex, follow';

export type Crumb = { name: string; path: string };
export type FaqEntry = { question: string; answer: string };

export function absoluteUrl(path = '/'): string {
  const relative = path.replace(/^\/+/, '').replace(/\/+$/, '');
  return relative ? `${SITE_URL}${relative}` : SITE_URL;
}

export function pageTitle(title?: string): string {
  return title ? `${title} · ${SITE.name}` : SITE.title;
}

/** Keep long playlist names from flooding the SERP title. */
export function compactTitle(value: string, max = 40): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * The FAQ is rendered on the landing page AND emitted as FAQPage structured
 * data, so the two must stay in the same order with the same wording.
 */
export const HOME_FAQ: FaqEntry[] = [
  {
    question: '能把网易云音乐的歌单迁移到 QQ 音乐吗？',
    answer:
      '可以。粘贴网易云音乐的公开歌单链接，渡口会读取曲名、歌手、专辑和顺序，匹配后在你的 QQ 音乐账号里新建一张歌单。反向从 QQ 音乐迁移到网易云音乐也支持。',
  },
  {
    question: '可以把歌单迁移到 Apple Music 吗？',
    answer:
      '可以。渡口可通过 Soundiiz 免费生成导入链接，超过 200 首会自动分段。启用 MusicKit 时，可授权后直接写入资料库。也可以下载 TXT 曲目表，用 TuneMyMusic 手动导入。',
  },
  {
    question: '迁移会改动我原来的歌单吗？',
    answer:
      '不会。渡口读取的是公开歌单的曲目，迁移会在目标平台新建一张歌单。',
  },
  {
    question: '需要安装 App 或浏览器插件吗？',
    answer:
      '渡口在浏览器里用。QQ 音乐、网易云音乐、酷狗和汽水用手机扫码连接，酷我用短信验证码连接。',
  },
  {
    question: '大歌单也能迁移吗？',
    answer:
      '渡口每张歌单最多保存 2,000 首。部分酷狗分享页只公开预览曲目，导入结果会显示实际读取数量。通过 Soundiiz 迁往 Apple Music 时，超过 200 首会拆成多个链接。',
  },
  {
    question: '支持哪些平台之间的迁移？',
    answer:
      `渡口可读取 ${PLAYLIST_SOURCE_NAMES}的公开歌单。可迁往 QQ 音乐、网易云音乐或 Apple Music。酷狗、汽水和酷我提供账号写入试用，开放状态以迁移面板为准。`,
  },
];

export type SeoGraphInput = {
  path?: string;
  title: string;
  description: string;
  crumbs?: Crumb[];
  faq?: FaqEntry[];
  includeApp?: boolean;
};

type JsonLd = Record<string, unknown>;

/**
 * Builds one @graph for a page: Organization + WebSite are always present,
 * WebApplication only on the landing page, plus WebPage / BreadcrumbList /
 * FAQPage for the current route.
 */
export function buildStructuredData({
  path = '/',
  title,
  description,
  crumbs,
  faq,
  includeApp = false,
}: SeoGraphInput): JsonLd {
  const url = absoluteUrl(path);
  const organizationId = `${SITE_URL}#organization`;
  const websiteId = `${SITE_URL}#website`;
  const applicationId = `${SITE_URL}#webapplication`;

  const organization: JsonLd = {
    '@type': 'Organization',
    '@id': organizationId,
    name: SITE.name,
    alternateName: SITE.shortName,
    url: SITE_URL,
    logo: {
      '@type': 'ImageObject',
      url: ICON_URL,
      width: 512,
      height: 512,
    },
  };

  const website: JsonLd = {
    '@type': 'WebSite',
    '@id': websiteId,
    url: SITE_URL,
    name: SITE.name,
    alternateName: SITE.latinName,
    description: SITE.description,
    inLanguage: SITE.language,
    publisher: { '@id': organizationId },
  };

  const webpage: JsonLd = {
    '@type': 'WebPage',
    '@id': `${url}#webpage`,
    url,
    name: title,
    description,
    inLanguage: SITE.language,
    isPartOf: { '@id': websiteId },
    primaryImageOfPage: {
      '@type': 'ImageObject',
      url: OG_IMAGE_URL,
    },
  };

  const graph: JsonLd[] = [organization, website, webpage];

  if (includeApp) {
    webpage.about = { '@id': applicationId };
    graph.push({
      '@type': 'WebApplication',
      '@id': applicationId,
      name: SITE.name,
      alternateName: SITE.latinName,
      url: SITE_URL,
      description: SITE.description,
      applicationCategory: 'MultimediaApplication',
      applicationSubCategory: '歌单迁移工具',
      operatingSystem: 'Web',
      browserRequirements: '需要支持 ES2022 的现代浏览器',
      inLanguage: SITE.language,
      isAccessibleForFree: true,
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'CNY',
      },
      featureList: [
        '导入六个平台的公开歌单',
        'QQ 音乐、网易云音乐扫码迁移及酷狗、汽水、酷我账号写入试用',
        '通过 Soundiiz 免费导入 Apple Music',
        'Apple Music MusicKit 站内直写',
        '自动匹配曲名、歌手与时长',
        '支持按页读取的大歌单',
        '扫码授权，登录态加密保存',
      ],
      screenshot: OG_IMAGE_URL,
      publisher: { '@id': organizationId },
    });
  }

  if (crumbs && crumbs.length > 1) {
    graph.push({
      '@type': 'BreadcrumbList',
      '@id': `${url}#breadcrumb`,
      itemListElement: crumbs.map((crumb, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: crumb.name,
        item: absoluteUrl(crumb.path),
      })),
    });
  }

  if (faq && faq.length > 0) {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      mainEntity: faq.map((entry) => ({
        '@type': 'Question',
        name: entry.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: entry.answer,
        },
      })),
    });
  }

  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}
