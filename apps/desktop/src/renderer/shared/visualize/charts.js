globalThis.chartOptions = function chartOptions(block, rows, columns, colors, theme, format) {
  const { chart, x, y, group, unit = "" } = block;
  const values = name => rows.map(row => row[columns.indexOf(name)]);
  const labels = values(x).map(String);
  const numbers = values(y[0]);
  const surface = theme["bg1-raised"];
  const font = { fontFamily: '"Geist Variable", system-ui, sans-serif', fontSize: 12 };
  const tooltip = {
    renderMode: "richText", confine: true, backgroundColor: theme.bg2, borderColor: theme.border3, borderWidth: 1,
    padding: [8, 12], textStyle: { ...font, color: theme.fg1 }, valueFormatter: value => format(value) + (unit ? " " + unit : ""),
  };
  const common = {
    color: colors, aria: { enabled: true }, textStyle: { ...font, color: theme.fg2 },
    animationDuration: 320, animationDurationUpdate: 220, animationEasing: "cubicOut",
    tooltip: { ...tooltip, trigger: "item" },
  };
  const text = { ...font, color: theme.fg3 };
  const axis = { axisLine: { show: false }, axisTick: { show: false }, axisLabel: { ...text, hideOverlap: true, margin: 10 },
    splitLine: { lineStyle: { color: theme.border1, type: [3, 4] } } };
  const category = { ...axis, type: "category", data: labels, splitLine: { show: false },
    axisLine: { show: true, lineStyle: { color: theme.border3 } } };
  const numeric = { ...axis, type: "value", splitNumber: 4 };
  const legend = { type: "scroll", top: 0, left: 0, icon: "circle", itemWidth: 8, itemHeight: 8, itemGap: 16,
    textStyle: { ...font, color: theme.fg2 }, pageIconColor: theme.fg2, pageTextStyle: text };
  const grid = { top: y.length > 1 ? 36 : 12, left: 2, bottom: 2, right: 16, containLabel: true };
  // Part-of-whole charts need one slice per category, so repeated categories are summed.
  const sums = new Map();
  labels.forEach((name, index) => sums.set(name, (sums.get(name) ?? 0) + (numbers[index] ?? 0)));
  const named = [...sums].map(([name, value]) => ({ name, value }));
  const whole = [...sums.values()].reduce((a, b) => a + b, 0) || 1;
  const label = { ...font, color: theme.fg2, overflow: "truncate", width: 110 };
  const emphasis = { focus: "self", blurScope: "series" };
  if (chart === "pie" || chart === "donut") {
    const total = numbers.filter(Number.isFinite).reduce((a, b) => a + b, 0);
    return { ...common,
      legend: { ...legend, top: "auto", bottom: 0, left: "center", formatter: name => name + "  " + Math.round(100 * sums.get(name) / whole) + "%" },
      title: chart === "donut" ? { text: format(total), subtext: y[0], left: "center", top: "36%", itemGap: 4,
        textStyle: { ...font, color: theme.fg1, fontSize: 24, fontWeight: 600 }, subtextStyle: text } : undefined,
      series: { type: "pie", data: named, name: y[0], radius: chart === "donut" ? ["54%", "76%"] : "74%", center: ["50%", "44%"],
        padAngle: chart === "donut" ? 2 : 0, minAngle: 2, emphasis: { scaleSize: 4 },
        label: { show: false },
        itemStyle: { borderColor: surface, borderWidth: chart === "donut" ? 0 : 2, borderRadius: 4 } } };
  }
  if (chart === "treemap") {
    return { ...common, series: { type: chart, data: named, name: y[0], roam: false, nodeClick: false, breadcrumb: { show: false },
      top: 0, left: 0, right: 0, bottom: 0, colorMappingBy: "index",
      label: { ...font, color: surface, fontWeight: 500, position: "insideTopLeft", padding: 6, formatter: "{b}\n{c}" },
      itemStyle: { borderColor: surface, borderWidth: 0, gapWidth: 3, borderRadius: 6 } } };
  }
  if (chart === "funnel") {
    return { ...common, series: { type: chart, data: named, name: y[0], sort: "descending", gap: 3, minSize: "14%",
      left: "4%", right: "34%", top: 8, bottom: 8, label: { ...label, color: theme.fg1, width: 150,
        formatter: item => item.name + "  " + format(item.value) + (item.dataIndex ? "  ·  " + Math.round(100 * item.value / Math.max(...sums.values())) + "%" : "") },
      labelLine: { lineStyle: { color: theme.border3 } }, itemStyle: { borderWidth: 0, borderRadius: 4 }, emphasis } };
  }
  if (chart === "graph" || chart === "sankey") {
    const targets = values(group).map(String);
    const names = [...new Set([...labels, ...targets])];
    const links = labels.map((source, index) => ({ source, target: targets[index], value: numbers[index] }));
    const weight = new Map();
    for (const link of links) for (const name of [link.source, link.target]) weight.set(name, (weight.get(name) ?? 0) + (link.value ?? 0));
    const peak = Math.max(1, ...weight.values());
    const most = Math.max(1, ...numbers.filter(Number.isFinite));
    const data = names.map((name, i) => ({ name, value: weight.get(name), itemStyle: { color: colors[i % 6] },
      symbolSize: 14 + 26 * Math.sqrt(weight.get(name) / peak) }));
    if (chart === "sankey") return { ...common, series: { type: chart, data, links, top: 8, bottom: 8, left: 2, right: 120,
      nodeWidth: 10, nodeGap: 14, draggable: false, emphasis: { focus: "adjacency" },
      itemStyle: { borderWidth: 0, borderRadius: 2 }, label: { ...label, color: theme.fg1 },
      lineStyle: { color: "gradient", opacity: 0.28, curveness: 0.5 } } };
    return { ...common, series: { type: chart, data, layout: "force", roam: true, zoom: 0.8, draggable: true, layoutAnimation: false,
      links: links.map(link => ({ ...link, lineStyle: { width: 1 + 3 * (link.value ?? 0) / most } })),
      force: { repulsion: 320, edgeLength: [70, 140], gravity: 0.08 }, edgeSymbol: ["none", "arrow"], edgeSymbolSize: 7,
      label: { ...label, show: true, position: "right", color: theme.fg1 }, emphasis: { focus: "adjacency", lineStyle: { opacity: 0.9 } },
      itemStyle: { borderColor: surface, borderWidth: 2 }, lineStyle: { color: theme.fg3, opacity: 0.45, curveness: 0.12 } } };
  }
  if (chart === "heatmap") {
    const horizontal = [...new Set(labels)];
    const vertical = [...new Set(values(group).map(String))];
    const data = values(group).map((key, i) => [horizontal.indexOf(labels[i]), vertical.indexOf(String(key)), numbers[i]]);
    const present = numbers.filter(Number.isFinite);
    return { ...common, grid: { ...grid, top: 4 }, xAxis: { ...category, data: horizontal, axisLine: { show: false } },
      yAxis: { ...category, data: vertical, axisLine: { show: false } },
      visualMap: { show: false, min: Math.min(...present), max: Math.max(...present), inRange: { color: [theme.bg2, colors[0]] } },
      series: { type: chart, data, label: { show: data.length <= 80, ...font, color: theme.fg1, formatter: item => format(item.value[2]) },
        itemStyle: { borderWidth: 3, borderColor: surface, borderRadius: 6 }, emphasis: { itemStyle: { borderColor: theme.fg1, borderWidth: 1 } } } };
  }
  if (chart === "radar") {
    const max = Math.max(1, ...y.flatMap(values).filter(Number.isFinite));
    return { ...common, legend: y.length > 1 ? legend : undefined,
      radar: { radius: "64%", center: ["50%", "54%"], splitNumber: 4, indicator: labels.map(name => ({ name, max })),
        axisName: { ...font, color: theme.fg2 }, splitArea: { show: false },
        splitLine: { lineStyle: { color: theme.border1 } }, axisLine: { lineStyle: { color: theme.border1 } } },
      series: { type: chart, symbol: "circle", symbolSize: 5, lineStyle: { width: 2 }, areaStyle: { opacity: 0.14 },
        data: y.map(name => ({ name, value: values(name) })) } };
  }
  const pointer = { type: "line", lineStyle: { color: theme.border3, type: [3, 4] }, shadowStyle: { color: theme.bg2, opacity: 0.6 }, label: { show: false } };
  const cartesian = { ...common, grid, xAxis: category, yAxis: numeric, tooltip: { ...tooltip, trigger: "axis", axisPointer: pointer } };
  const bar = { barMaxWidth: 36, barCategoryGap: "38%", itemStyle: { borderRadius: [4, 4, 0, 0] }, emphasis };
  if (chart === "histogram") {
    const samples = numbers.filter(Number.isFinite);
    const min = Math.min(...samples);
    const range = Math.max(...samples) - min;
    const count = range ? Math.min(24, Math.ceil(Math.sqrt(samples.length))) : 1;
    const width = range / count || 1;
    const bins = Array(count).fill(0);
    for (const sample of samples) bins[Math.min(count - 1, Math.floor((sample - min) / width))]++;
    category.data = bins.map((_, index) => format(min + index * width) + " – " + format(min + (index + 1) * width));
    return { ...cartesian, tooltip: { ...cartesian.tooltip, valueFormatter: format, axisPointer: { ...pointer, type: "shadow" } },
      series: { ...bar, type: "bar", name: "Frequency", data: bins, barCategoryGap: "6%" } };
  }
  if (chart === "waterfall") {
    let total = 0;
    const data = numbers.map((value, i) => {
      const start = total;
      total += value ?? 0;
      return [i, start, total, value];
    });
    return { ...cartesian, tooltip: { ...tooltip, trigger: "item" }, series: { type: "custom", name: y[0], data, encode: { x: 0, y: [1, 2], tooltip: 3 },
      renderItem(_, api) {
        const start = api.coord([api.value(0), api.value(1)]);
        const end = api.coord([api.value(0), api.value(2)]);
        const width = Math.min(36, api.size([1, 0])[0] * 0.62);
        return { type: "rect", shape: { x: start[0] - width / 2, y: Math.min(start[1], end[1]), width,
          height: Math.max(2, Math.abs(end[1] - start[1])), r: 3 }, style: { fill: api.value(3) < 0 ? theme["red-text"] : colors[0] } };
      } } };
  }
  const type = { area: "line", stacked: "bar" }[chart] || chart;
  const scatter = type === "scatter";
  const bars = type === "bar";
  if (!scatter) category.data = [...new Set(labels)];
  // Long rows repeat each x once per group, so every series is totalled per x.
  const split = group ? [...new Set(values(group).map(String))] : [null];
  const lines = scatter ? y.map(name => ({ name, data: values(name).map((value, i) => [rows[i][columns.indexOf(x)], value]) }))
    : split.flatMap(part => y.map(name => {
      const totals = new Map();
      rows.forEach((row, i) => {
        if (part !== null && String(row[columns.indexOf(group)]) !== part) return;
        const value = row[columns.indexOf(name)];
        if (value !== null) totals.set(labels[i], (totals.get(labels[i]) ?? 0) + value);
      });
      return { name: part === null ? name : y.length > 1 ? part + " · " + name : part, data: category.data.map(key => totals.get(key) ?? null) };
    }));

  // ECharts describes stacked bars from its internal stacking dimensions.
  const aria = chart === "stacked" ? { enabled: true, label: { description: "Stacked bar chart of " + lines.length + " series. " +
    lines.map(line => line.name + ": " + category.data.map((key, i) => key + " " + (line.data[i] === null ? "no value" : format(line.data[i]))).join(", ")).join(". ") + "." } }
    : common.aria;

  return { ...cartesian, aria, xAxis: scatter ? { ...numeric, name: x, nameLocation: "middle", nameGap: 26, nameTextStyle: text } : { ...category, boundaryGap: bars, axisLabel: { ...category.axisLabel, alignMinLabel: bars ? undefined : "left", alignMaxLabel: bars ? undefined : "right" } },
    grid: { ...grid, top: lines.length > 1 ? 36 : 12, bottom: scatter ? 22 : 2 },
    legend: lines.length > 1 ? legend : undefined,
    tooltip: scatter ? { ...tooltip, trigger: "item" } : { ...cartesian.tooltip, axisPointer: { ...pointer, type: bars ? "shadow" : "line" } },
    series: lines.map(({ name, data }, index) => ({
      ...(bars ? bar : {}), name, type, data, connectNulls: true,
      stack: chart === "stacked" ? "total" : undefined,
      smooth: 0.35, smoothMonotone: "x", symbol: "circle", symbolSize: scatter ? 9 : 7, showSymbol: rows.length < 2,
      lineStyle: { width: 2 }, emphasis: bars ? emphasis : { scale: 1.4 },
      itemStyle: { borderRadius: chart === "stacked" ? (index === lines.length - 1 ? [4, 4, 0, 0] : 0) : [4, 4, 0, 0],
        opacity: scatter ? 0.85 : 1, borderColor: scatter ? surface : undefined, borderWidth: scatter ? 1 : 0 },
      // Fading to the card surface at partial opacity reads as fading to nothing.
      areaStyle: chart === "area" ? { opacity: 0.28, color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1,
        colorStops: [{ offset: 0, color: colors[index % colors.length] }, { offset: 1, color: surface }] } } : undefined,
    })) };
};
