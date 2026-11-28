const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

describe('Verifikasi Ketersediaan Pilihan Tahun 2027 di Seluruh View', () => {
  const readView = (relPath) => fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');

  test('billing.ejs harus memuat formula Math.max(..., 2027) pada filter bar dan modal generate', () => {
    const content = readView('views/admin/billing.ejs');

    // 1. Verifikasi filter bar mencakup 2027
    expect(content).toMatch(/for\(let y=Math\.max\(new Date\(\)\.getFullYear\(\)\s*\+\s*1,\s*2027\);/);

    // 2. Render simulasi filter bar EJS
    const filterSnippet = `
      <select name="year">
        <% for(let y=Math.max(new Date().getFullYear() + 1, 2027); y>=2023; y--){ %>
        <option value="<%= y %>" <%= filterYear==y?'selected':'' %>><%= y %></option>
        <% } %>
      </select>
    `;
    const renderedFilter = ejs.render(filterSnippet, { filterYear: 2026 });
    expect(renderedFilter).toContain('<option value="2027" >2027</option>');
    expect(renderedFilter).toContain('<option value="2026" selected>2026</option>');

    // 3. Render simulasi modal generate tagihan bulanan
    const modalSnippet = `
      <select name="year" required>
        <% for(let y=Math.max(new Date().getFullYear() + 1, 2027); y>=2023; y--){ %>
        <option value="<%= y %>" <%= y===new Date().getFullYear() ? 'selected' : '' %>><%= y %></option>
        <% } %>
      </select>
    `;
    const renderedModal = ejs.render(modalSnippet, {});
    expect(renderedModal).toContain('<option value="2027" >2027</option>');
    expect(renderedModal).toContain('<option value="2026" selected>2026</option>');
  });

  test('billing_due_distribution.ejs harus menyertakan opsi 2027', () => {
    const content = readView('views/admin/billing_due_distribution.ejs');
    expect(content).toMatch(/for\(let y=Math\.max\(new Date\(\)\.getFullYear\(\)\s*\+\s*1,\s*2027\);/);

    const snippet = `
      <% for(let y=Math.max(new Date().getFullYear() + 1, 2027); y>=2023; y--){ %>
        <option value="<%= y %>" <%= filterYear==y?'selected':'' %>><%= y %></option>
      <% } %>
    `;
    const rendered = ejs.render(snippet, { filterYear: 2027 });
    expect(rendered).toContain('<option value="2027" selected>2027</option>');
  });

  test('reports.ejs harus menyertakan opsi 2027 pada filter tahun laporan', () => {
    const content = readView('views/admin/reports.ejs');
    expect(content).toMatch(/for\(let y=Math\.max\(new Date\(\)\.getFullYear\(\)\s*\+\s*1,\s*2027\);/);

    const snippet = `
      <% for(let y=Math.max(new Date().getFullYear() + 1, 2027); y>=2023; y--){ %>
      <option value="<%= y %>" <%= filterYear==y?'selected':'' %>><%= y %></option>
      <% } %>
    `;
    const rendered = ejs.render(snippet, { filterYear: 2026 });
    expect(rendered).toContain('<option value="2027" >2027</option>');
  });

  test('customers.ejs dan psb.ejs harus menggunakan formula Math.max(..., 2027)', () => {
    const custContent = readView('views/admin/customers.ejs');
    const psbContent = readView('views/admin/psb.ejs');

    expect(custContent).toMatch(/for\(let y=Math\.max\(new Date\(\)\.getFullYear\(\)\s*\+\s*1,\s*2027\);/);
    expect(psbContent).toMatch(/for\(let y=Math\.max\(new Date\(\)\.getFullYear\(\)\s*\+\s*1,\s*2027\);/);
  });

  test('collector/dashboard.ejs harus menyertakan opsi 2027 pada dropdown tahun', () => {
    const content = readView('views/collector/dashboard.ejs');
    expect(content).toContain('const maxY = Math.max(baseY + 1, 2027);');

    const snippet = `
      <% const baseY = Number(year) || new Date().getFullYear(); const maxY = Math.max(baseY + 1, 2027); %>
      <% for (let y=baseY-2; y<=maxY; y++) { %>
        <option value="<%= y %>" <%= Number(year)===y ? 'selected' : '' %>><%= y %></option>
      <% } %>
    `;
    const rendered = ejs.render(snippet, { year: '2026' });
    expect(rendered).toContain('<option value="2027" >2027</option>');
    expect(rendered).toContain('<option value="2026" selected>2026</option>');
  });
});
