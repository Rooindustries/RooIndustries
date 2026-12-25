const appendQueryParam = (params, key, value) => {
  if (value === undefined || value === null) return;
  params.append(String(key), String(value));
};

export const buildQueryString = (searchParams) => {
  const params = new URLSearchParams();

  Object.entries(searchParams).forEach(([key, value]) => {
    if (Array.isArray(value)) {
      value.forEach((item) => {
        appendQueryParam(params, key, item);
      });
      return;
    }

    appendQueryParam(params, key, value);
  });

  const query = params.toString();
  return query ? `?${query}` : "";
};
