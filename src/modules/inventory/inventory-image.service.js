
const WIKIMEDIA_API =
  "https://commons.wikimedia.org/w/api.php";

const ALLOWED_LICENSES = [
  "public domain",
  "cc0",
  "cc by",
  "cc by-sa",
];

function isAllowedLicense(value = "") {
  const normalized = value.toLowerCase();

  return ALLOWED_LICENSES.some((license) =>
    normalized.includes(license)
  );
}

function cleanText(value = "") {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .trim();
}

export async function findInventoryItemImage(itemName) {
  if (!itemName || typeof itemName !== "string") {
    return null;
  }

  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: `${itemName} food ingredient`,
    gsrnamespace: "6",
    gsrlimit: "10",
    prop: "imageinfo",
    iiprop: "url|extmetadata",
    iiurlwidth: "500",
    format: "json",
    origin: "*",
  });

  try {
    const response = await fetch(
      `${WIKIMEDIA_API}?${params.toString()}`,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": "LOBII-Restaurant-Management/1.0",
        },
        signal: AbortSignal.timeout(7000),
      }
    );

    if (!response.ok) {
      return null;
    }

    const result = await response.json();
    const pages = Object.values(result.query?.pages ?? {});

    for (const page of pages) {
      const image = page.imageinfo?.[0];

      if (!image?.thumburl || !image?.descriptionurl) {
        continue;
      }

      const metadata = image.extmetadata ?? {};
      const license = cleanText(
        metadata.LicenseShortName?.value ?? ""
      );

      if (!isAllowedLicense(license)) {
        continue;
      }

      const creator = cleanText(
        metadata.Artist?.value ?? "Unknown creator"
      );

      return {
        imageUrl: image.thumburl,
        imageSourceUrl: image.descriptionurl,
        imageAttribution: `${creator} — ${license}`,
      };
    }

    return null;
  } catch (error) {
    // Image lookup must never prevent inventory creation.
    console.error(
      "Inventory image lookup failed:",
      error.message
    );

    return null;
  }
}
