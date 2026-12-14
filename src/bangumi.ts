import { HttpError } from "./types";
import type {
  EpisodeBrief,
  Env,
  ImageSet,
  Paged,
  RefreshMode,
  SubjectListItem,
} from "./types";
import {
  baseApi,
  baseWeb,
  pickDisplayName,
  pickImage,
  positiveNumber,
  seasonFromDate,
  toInt,
  userAgent,
} from "./utils";

type SearchSubjectsResponse = {
  total?: number;
  limit?: number;
  offset?: number;
  data: BangumiSubject[];
};

type BangumiSubject = {
  id: number;
  type?: number;
  name: string;
  name_cn?: string;
  summary?: string;
  nsfw?: boolean;
  short_summary?: string;
  date?: string;
  platform?: string;
  eps?: number;
  total_episodes?: number;
  images?: ImageSet | null;
  rating?: {
    rank?: number;
    total?: number;
    score?: number;
    count?: Record<string, number>;
  };
  collection?: {
    wish?: number;
    collect?: number;
    doing?: number;
    on_hold?: number;
    dropped?: number;
  };
  tags?: Array<{ name: string; count?: number }>;
  meta_tags?: string[];
};

type EpisodesResponse = {
  total: number;
  data: Array<{
    id: number;
    sort: number;
    ep?: number;
    airdate?: string;
    comment?: number;
  }>;
};

type CalendarResponse = Array<{
  weekday: {
    en: string;
    cn: string;
    ja?: string;
    id: number;
  };
  items: BangumiSubject[];
}>;

export type SearchInput = {
  q: string;
  limit: number;
  offset: number;
  sort: "match" | "heat" | "rank" | "score";
  tags: string[];
  metaTags: string[];
  airDates: string[];
  ratings: string[];
  ranks: string[];
  includeNsfw: boolean;
};

/**
 * How long one Bangumi request may take. A client waits on a request; a
 * cron run waits on nobody, and Bangumi now and then takes over 10 s to
 * answer, which used to fail a whole season catalogue in the daily refresh.
 */
const REQUEST_TIMEOUT_MS: Record<RefreshMode, number> = { request: 10_000, cron: 30_000 };

export class BangumiClient {
  /** [deadline], when given, also ends whatever request is still running: the time a batch has in all. */
  constructor(
    private readonly env: Env,
    private readonly mode: RefreshMode,
    private readonly deadline?: AbortSignal,
  ) {}

  async searchSubjects(input: SearchInput): Promise<Paged<SubjectListItem>> {
    const filter: Record<string, unknown> = {
      type: [2],
    };
    if (input.tags.length > 0) filter.tag = input.tags;
    if (input.metaTags.length > 0) filter.meta_tags = input.metaTags;
    if (input.airDates.length > 0) filter.air_date = input.airDates;
    if (input.ratings.length > 0) filter.rating = input.ratings;
    if (input.ranks.length > 0) filter.rank = input.ranks;
    if (input.includeNsfw) filter.nsfw = null;
    else filter.nsfw = false;

    const response = await this.fetchJson<SearchSubjectsResponse>(
      `/v0/search/subjects?limit=${input.limit}&offset=${input.offset}`,
      {
        method: "POST",
        body: JSON.stringify({
          keyword: input.q,
          sort: input.sort,
          filter,
        }),
      },
    );

    const total = response.total ?? response.data.length;
    const limit = response.limit ?? input.limit;
    const offset = response.offset ?? input.offset;
    return {
      total,
      limit,
      offset,
      hasMore: offset + limit < total && offset + limit <= 5000,
      data: response.data.map((subject) => this.mapSubjectListItem(subject)),
    };
  }

  async getSubject(subjectId: number): Promise<SubjectListItem> {
    const subject = await this.fetchJson<BangumiSubject>(
      `/v0/subjects/${subjectId}`,
    );
    return this.mapSubjectListItem(subject);
  }

  /** Anime premiering in [month] (`YYYY-MM`), up to 100 from [offset], and how many there are. */
  async browseMonth(month: string, offset: number): Promise<{ total: number; data: SubjectListItem[] }> {
    const [year, number] = month.split("-").map(Number);
    const page = await this.fetchJson<{ total: number; data: BangumiSubject[] }>(
      `/v0/subjects?type=2&year=${year}&month=${number}&limit=100&offset=${offset}`,
    );
    return { total: page.total, data: page.data.map((subject) => this.mapSubjectListItem(subject)) };
  }

  /**
   * Main episodes at [offset], up to 100, and how many the subject has.
   * Undated or placeholder entries (Bangumi dates unaired ones 2099) are
   * left out.
   */
  async getMainEpisodes(
    subjectId: number,
    offset: number,
  ): Promise<{ total: number; data: EpisodeBrief[] }> {
    const page = await this.fetchJson<EpisodesResponse>(
      `/v0/episodes?subject_id=${subjectId}&type=0&limit=100&offset=${offset}`,
    );
    return {
      total: page.total,
      data: page.data
        .filter((episode) => /^\d{4}-\d{2}-\d{2}$/.test(episode.airdate ?? ""))
        .map((episode) => ({
          id: episode.id,
          sort: episode.sort,
          ep: positiveNumber(episode.ep),
          airdate: episode.airdate!,
          comments: episode.comment ?? 0,
        })),
    };
  }

  async getCalendar(): Promise<CalendarResponse> {
    return this.fetchJson<CalendarResponse>("/calendar", { auth: false });
  }

  async getCalendarSubjects(): Promise<SubjectListItem[]> {
    const calendar = await this.getCalendar();
    const bySubjectId = new Map<number, SubjectListItem>();
    for (const day of calendar) {
      for (const subject of day.items) {
        bySubjectId.set(subject.id, this.mapSubjectListItem(subject));
      }
    }
    return [...bySubjectId.values()];
  }

  mapSubjectListItem(subject: BangumiSubject): SubjectListItem {
    const tags =
      subject.tags
        ?.filter((tag) => tag.name)
        .map((tag) => ({ name: tag.name, count: tag.count })) ?? [];
    const metaTags = subject.meta_tags?.filter(Boolean) ?? [];
    return {
      subjectId: subject.id,
      name: subject.name,
      nameCn: subject.name_cn || undefined,
      displayName: pickDisplayName(subject.name, subject.name_cn),
      type: "anime",
      coverUrl: pickImage(subject.images),
      summary: subject.summary || subject.short_summary || undefined,
      shortSummary: subject.short_summary || undefined,
      airDate: subject.date || undefined,
      season: seasonFromDate(subject.date),
      platform: subject.platform || undefined,
      // The planned count (话数); 0 while unknown, as for year-round shows,
      // rather than the episodes listed so far.
      episodeTotal: positiveNumber(subject.eps ?? subject.total_episodes),
      nsfw: subject.nsfw,
      score: positiveNumber(subject.rating?.score),
      rank: positiveNumber(subject.rating?.rank),
      ratingCount: positiveNumber(subject.rating?.total),
      // The legacy calendar counts only watching; its subjects get stats
      // from a fuller source.
      collectionStats: subject.collection?.wish == null ? undefined : {
        wish: subject.collection.wish,
        watching: subject.collection.doing ?? 0,
        completed: subject.collection.collect ?? 0,
        on_hold: subject.collection.on_hold ?? 0,
        dropped: subject.collection.dropped ?? 0,
      },
      tags,
      metaTags,
      url: `${baseWeb(this.env)}/subject/${subject.id}`,
    };
  }

  private async fetchJson<T>(
    path: string,
    init?: RequestInit & { auth?: boolean },
  ): Promise<T> {
    const headers = new Headers(init?.headers);
    headers.set("accept", "application/json");
    headers.set("user-agent", userAgent(this.env));
    if (init?.method && init.method !== "GET")
      headers.set("content-type", "application/json");
    if (init?.auth !== false && this.env.BANGUMI_ACCESS_TOKEN) {
      headers.set("authorization", `Bearer ${this.env.BANGUMI_ACCESS_TOKEN}`);
    }

    const ownTime = AbortSignal.timeout(REQUEST_TIMEOUT_MS[this.mode]);
    let response: Response;
    try {
      response = await fetch(`${baseApi(this.env)}${path}`, {
        ...init,
        headers,
        signal: this.deadline ? AbortSignal.any([this.deadline, ownTime]) : ownTime,
      });
    } catch (error) {
      const timeout = error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name);
      throw new HttpError(timeout ? 504 : 502, timeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE",
        error instanceof Error ? error.message : "Bangumi is unavailable.");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new HttpError(
        response.status === 404 ? 404 : response.status === 429 ? 429 : 502,
        response.status === 404 ? "NOT_FOUND" : response.status === 429 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_UNAVAILABLE",
        `Bangumi API ${response.status} ${path}: ${text.slice(0, 200)}`,
        undefined, response.headers.get("retry-after") ?? undefined,
      );
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      const timeout = error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name);
      throw new HttpError(timeout ? 504 : 502, timeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE",
        error instanceof Error ? error.message : "Invalid Bangumi response.");
    }
  }
}

export function subjectIdFromSites(
  sites: Array<{ site?: string; id?: string | number | null }>,
): number | undefined {
  const bgm = sites.find((site) => site.site === "bangumi" && site.id != null);
  return toInt(typeof bgm?.id === "string" ? Number(bgm.id) : bgm?.id);
}

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await mapper(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
