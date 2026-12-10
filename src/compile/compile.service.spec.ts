import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CompileService } from './compile.service';
import { CompileDto } from './dto/compile.dto';

function serviceWith(env: Record<string, string | undefined>) {
  const config = {
    get: (name: string) => env[name],
  } as unknown as ConfigService;
  return new CompileService(config);
}

const document: CompileDto = {
  files: [
    {
      path: 'main.tex',
      content: '\\documentclass{article}\\begin{document}x\\end{document}',
    },
  ],
};

function answer(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
  });
}

describe('CompileService', () => {
  const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
  const savedFetch = global.fetch;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock;
    delete process.env.TEXER_COMPILER_URL;
  });
  afterAll(() => {
    global.fetch = savedFetch;
    process.env = savedEnv;
  });

  it("calls TeXeR's compiler with Axya's key and the compiler's own request shape", async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        success: true,
        pdf: 'JVBERi0=',
        log: 'ok',
        errors: [],
        duration: 812,
      }),
    );
    const result = await serviceWith({ TEXER_COMPILER_KEY: 'ck_test' }).compile(
      document,
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://compile.texer.org/compile');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-Compiler-Key']).toBe(
      'ck_test',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      files: document.files,
      mainFile: 'main.tex',
      engine: 'pdflatex',
      compileMode: 'normal',
      stopOnFirstError: false,
    });
    expect(result).toEqual({
      success: true,
      pdf: 'JVBERi0=',
      log: 'ok',
      errors: [],
      duration: 812,
    });
  });

  it('follows TEXER_COMPILER_URL when it is set', async () => {
    process.env.TEXER_COMPILER_URL = 'http://localhost:3500/';
    fetchMock.mockResolvedValue(
      answer(200, {
        success: true,
        pdf: null,
        log: '',
        errors: [],
        duration: 1,
      }),
    );
    await serviceWith({}).compile(document);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3500/compile');
  });

  it('returns a failed compile as a result, with its log and error lines', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        success: false,
        pdf: null,
        log: '! Undefined control sequence.',
        errors: ['Undefined control sequence.'],
        duration: 40,
      }),
    );
    await expect(serviceWith({}).compile(document)).resolves.toMatchObject({
      success: false,
      pdf: null,
      errors: ['Undefined control sequence.'],
    });
  });

  it('refuses in production without a key, and never calls the compiler', async () => {
    await expect(
      serviceWith({ NODE_ENV: 'production' }).compile(document),
    ).rejects.toThrow('LaTeX compilation is not set up on this server.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends no key header outside production when none is set', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        success: true,
        pdf: null,
        log: '',
        errors: [],
        duration: 1,
      }),
    );
    await serviceWith({ NODE_ENV: 'development' }).compile(document);
    const headers = fetchMock.mock.calls[0][1].headers as Record<
      string,
      string
    >;
    expect(headers['X-Compiler-Key']).toBeUndefined();
  });

  it('refuses a main file that is not among the files, and a document that is too large', async () => {
    await expect(
      serviceWith({}).compile({ ...document, mainFile: 'other.tex' }),
    ).rejects.toThrow('The main file "other.tex" is not among the files sent.');
    const big = 'x'.repeat(2_000_000);
    await expect(
      serviceWith({}).compile({
        files: [0, 1, 2, 3, 4].map((n) => ({
          path: `f${n}.tex`,
          content: big,
        })),
      }),
    ).rejects.toThrow('The document is too large to compile');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns a rate limit, a busy compiler, an unreachable compiler, and an unreadable answer into plain errors', async () => {
    const service = serviceWith({});
    fetchMock.mockResolvedValueOnce(answer(429, { success: false }));
    await expect(service.compile(document)).rejects.toMatchObject({
      status: 429,
    });
    fetchMock.mockResolvedValueOnce(answer(503, 'busy'));
    await expect(service.compile(document)).rejects.toMatchObject({
      status: 503,
    });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(service.compile(document)).rejects.toMatchObject({
      status: 503,
    });
    fetchMock.mockResolvedValueOnce(answer(200, '<html>not json</html>'));
    await expect(service.compile(document)).rejects.toMatchObject({
      status: 502,
    });
  });
});

describe('CompileDto', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const check = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: CompileDto });
  const messagesOf = async (body: unknown): Promise<string[]> => {
    try {
      await check(body);
      return [];
    } catch (error) {
      const response = (
        error as { getResponse(): { message: string[] } }
      ).getResponse();
      return response.message;
    }
  };

  it('accepts a document and drops properties it does not declare', async () => {
    const result = (await check({
      ...document,
      engine: 'xelatex',
      shell: 'rm -rf /',
    })) as CompileDto & { shell?: string };
    expect(result.engine).toBe('xelatex');
    expect(result.shell).toBeUndefined();
  });

  it.each(['../secrets.tex', '/etc/passwd', 'a/../../b.tex', 'a\\b.tex'])(
    'refuses the file path %s',
    async (path) => {
      const messages = await messagesOf({
        files: [{ path, content: 'x' }],
      });
      expect(messages.join(' ')).toContain('cannot start with a slash');
    },
  );

  it('accepts ordinary nested paths', async () => {
    await expect(
      messagesOf({
        files: [
          { path: 'main.tex', content: 'x' },
          { path: 'figures/plot 1.tex', content: 'x' },
          { path: 'refs.v2.bib', content: 'x' },
        ],
      }),
    ).resolves.toEqual([]);
  });

  it('says what is wrong in words', async () => {
    expect(await messagesOf({ files: [] })).toContain(
      'Add at least one file to compile.',
    );
    expect(
      await messagesOf({ ...document, engine: 'latexmk; curl evil' }),
    ).toContain('Choose pdflatex, xelatex, or lualatex as the engine.');
  });
});
