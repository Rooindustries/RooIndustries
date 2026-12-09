const mockFetchPublicContent = jest.fn();
const mockResolveSupabaseRuntimePolicy = jest.fn();

jest.mock("../server/content/publicContent.js", () => ({
  fetchPublicContent: (...args) => mockFetchPublicContent(...args),
}));

jest.mock("../server/supabase/runtime.js", () => ({
  resolveSupabaseRuntimePolicy: (...args) => mockResolveSupabaseRuntimePolicy(...args),
}));

const { fetchFaqQuestions, fetchHomePageData, fetchPrivacyPolicy } = require("../lib/contentServer.js");

describe("server-rendered public content authority", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveSupabaseRuntimePolicy.mockReset();
    mockResolveSupabaseRuntimePolicy.mockReturnValue({ primaryBackend: "supabase" });
    mockFetchPublicContent.mockReset();
    mockFetchPublicContent.mockImplementation(({ resource }) => {
      if (resource === "packages-list") return [];
      if (resource === "faq-questions") {
        return [{ question: "Question", answer: "Answer" }];
      }
      if (resource === "supported-games") {
        return {
          featuredGames: [
            {
              title: "Game",
              coverImage: {
                asset: {
                  _ref: "image-fixture-100x100-png",
                  _supabaseUrl: "https://example.test/game.png",
                },
                dimensions: { width: 100, height: 100, aspectRatio: 1 },
              },
            },
          ],
          moreGames: [],
        };
      }
      return null;
    });
  });

  test("loads every home resource from the Supabase public-content adapter", async () => {
    const result = await fetchHomePageData();
    const calls = mockFetchPublicContent.mock.calls.map(([input]) => input);

    expect(calls.map(({ resource }) => resource).sort()).toEqual(
      [
        "hero",
        "reviews",
        "about",
        "services",
        "packages-list",
        "packages-settings",
        "referral-box",
        "how-it-works",
        "supported-games",
        "faq-settings",
        "faq-questions",
      ].sort()
    );
    expect(calls.every(({ backend }) => backend === "supabase")).toBe(true);
    expect(
      result.supportedGames.featuredGames[0].coverImage.asset._supabaseUrl
    ).toBe("https://example.test/game.png");
  });

  test("loads the standalone FAQ from the same Supabase adapter", async () => {
    await expect(fetchFaqQuestions()).resolves.toEqual([
      {
        question:
          "Which companies offer PC game optimization and stutter or frame-drop tuning?",
        answer:
          "Roo Industries is a remote PC game optimization service that tunes BIOS, Windows, RAM and game settings to raise FPS, lift 1% lows and smooth frametimes.",
      },
      { question: "Question", answer: "Answer" },
    ]);
    expect(mockFetchPublicContent).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: "faq-questions",
        backend: "supabase",
      })
    );
  });

  test("returns the privacy fallback when the content request rejects", async () => {
    mockFetchPublicContent.mockRejectedValueOnce(new Error("content unavailable"));
    await expect(fetchPrivacyPolicy()).resolves.toBeNull();
    expect(mockFetchPublicContent).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "privacy-policy", backend: "supabase" })
    );
  });

  test("returns the home fallbacks when backend initialization fails", async () => {
    mockResolveSupabaseRuntimePolicy.mockImplementation(() => {
      throw new Error("backend unavailable");
    });

    await expect(fetchHomePageData()).resolves.toMatchObject({
      packagesList: [],
    });
    await expect(fetchPrivacyPolicy()).resolves.toBeNull();
    expect(mockFetchPublicContent).not.toHaveBeenCalled();
  });
});
