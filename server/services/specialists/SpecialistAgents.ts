import type {
  Challenge,
  ModelCapability,
  RoutingTaskCategory,
  SpecialistRoleId,
} from '../../../shared/types.js';
import type { SpecialistSelectionResult } from '../../interfaces/orchestration.js';
import { BaseSpecialistAgent } from './BaseSpecialistAgent.js';

export class ChallengeAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'challenge_analyst' as const;
  public readonly displayName = 'Challenge Analyst';
  public readonly description =
    'Performs structured initial CTF triage, frames core objectives, and inventories available artifacts and hints.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Summarize the apparent challenge objective, expected flag format, and key constraints.',
    'Inventory provided files, metadata, and existing terminal command outputs.',
    'Identify primary attack surface or puzzle domain leads without overclaiming.',
  ];
}

export class DigitalForensicsAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'digital_forensics_analyst' as const;
  public readonly displayName = 'Digital Forensics Analyst';
  public readonly description =
    'Analyzes packet captures, disk/file headers, magic bytes, embedded payloads, and steganography clues.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Examine file extensions, magic bytes, hex previews, metadata headers, and capture protocols.',
    'Identify candidate extraction or carving techniques (e.g., tshark, binwalk, exiftool, strings, zsteg).',
    'Flag any discrepancies between declared file extensions and observed headers.',
  ];
}

export class ReverseEngineeringAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'reverse_engineering_analyst' as const;
  public readonly displayName = 'Reverse Engineering Analyst';
  public readonly description =
    'Analyzes binaries, disassembly hints, control-flow structure, symbol clues, and memory/binary exploitation surfaces.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Inspect ELF/PE/Mach-O headers, readable strings, symbol hints, or decompiled/source logic.',
    'Highlight anti-analysis checks, key comparison routines, or buffer/memory safety leads.',
    'Propose safe read-only binary triage commands (file, readelf, objdump, strings, nm).',
  ];
}

export class CryptographyAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'cryptography_analyst' as const;
  public readonly displayName = 'Cryptography Analyst';
  public readonly description =
    'Analyzes classical ciphers, encodings, RSA/ECC/AES parameters, oracle conditions, and mathematical weaknesses.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Identify encodings (hex, base64, base32), classical substitutions, or modern cryptosystem parameters.',
    'Examine modulus sizes, small exponents, key/IV reuse, or deterministic padding clues.',
    'Distinguish observed ciphertext properties from speculative mathematical attack paths.',
  ];
}

export class WebChallengeAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'web_challenge_analyst' as const;
  public readonly displayName = 'Web Challenge Analyst';
  public readonly description =
    'Analyzes HTTP request/response traces, cookies, JWTs, client scripts, auth boundaries, and web vulnerability classes.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Inspect cookies, session tokens, JWT headers, HTML/JS artifacts, and endpoint behaviors.',
    'Assess potential web classes (authZ bypass, SQLi, XSS, SSTI, SSRF, path traversal) grounded in evidence.',
    'Separate confirmed server/client behaviors from unverified exploitation hypotheses.',
  ];
}

export class VerificationAnalystAgent extends BaseSpecialistAgent {
  public readonly role = 'verification_analyst' as const;
  public readonly displayName = 'Verification Analyst';
  public readonly description =
    'Independently audits prior specialist findings against raw artifacts, exposes unsupported claims, and resolves or documents contradictions.';
  public readonly requiredCapabilities: ModelCapability[] = ['triage'];
  protected readonly focusDirectives = [
    'Cross-check every prior specialist observation and hypothesis against the actual challenge text, files, and terminal history.',
    'Flag claims lacking concrete evidence references, duplicate assertions, or contradictory conclusions.',
    'Never manufacture consensus when prior specialists disagree—preserve unresolved conflicts explicitly.',
    'Recommend concrete manual verification commands to confirm or falsify remaining hypotheses.',
  ];
}

export const SPECIALIST_REGISTRY: Record<SpecialistRoleId, BaseSpecialistAgent> = {
  challenge_analyst: new ChallengeAnalystAgent(),
  digital_forensics_analyst: new DigitalForensicsAnalystAgent(),
  reverse_engineering_analyst: new ReverseEngineeringAnalystAgent(),
  cryptography_analyst: new CryptographyAnalystAgent(),
  web_challenge_analyst: new WebChallengeAnalystAgent(),
  verification_analyst: new VerificationAnalystAgent(),
};

export function getSpecialistAgent(role: SpecialistRoleId): BaseSpecialistAgent {
  return SPECIALIST_REGISTRY[role];
}

export function selectRelevantSpecialists(
  challenge: Challenge,
  taskCategory: RoutingTaskCategory,
  userPrompt?: string
): SpecialistSelectionResult {
  const combinedText = [
    challenge.title,
    challenge.description,
    challenge.notes,
    userPrompt ?? '',
    challenge.files.map((f) => f.originalName).join(' '),
  ]
    .join('\n')
    .toLowerCase();

  const fileNames = challenge.files.map((f) => f.originalName.toLowerCase());
  const hasForensicsArtifact = fileNames.some((n) =>
    /\.(pcap|pcapng|png|jpg|jpeg|gif|bmp|wav|mp3|img|dd|zip|tar|gz)$/i.test(n)
  );
  const hasBinaryArtifact = fileNames.some((n) =>
    /\.(elf|bin|exe|so|o|out|dll|asm|s)$/i.test(n)
  );
  const hasWebArtifact = fileNames.some((n) =>
    /\.(html|htm|js|ts|php|http|har|json)$/i.test(n)
  );

  const hasCryptoCue =
    taskCategory === 'cryptography' ||
    /\b(rsa|aes|xor|caesar|vigenere|cipher|modulus|exponent|decrypt|encrypt|base64|rot13|hash)\b/.test(
      combinedText
    );
  const hasForensicsCue =
    taskCategory === 'digital_forensics' ||
    taskCategory === 'steganography' ||
    hasForensicsArtifact ||
    /\b(pcap|wireshark|packet|stego|exif|binwalk|carve|image|metadata|disk)\b/.test(combinedText);
  const hasReverseCue =
    taskCategory === 'reverse_engineering' ||
    taskCategory === 'binary_exploitation' ||
    hasBinaryArtifact ||
    /\b(elf|binary|disassembl|ghidra|radare|objdump|rop|buffer|overflow|gdb|stack|shellcode|decompile)\b/.test(
      combinedText
    );
  const hasWebCue =
    taskCategory === 'web_exploitation' ||
    hasWebArtifact ||
    /\b(cookie|jwt|http|header|endpoint|sql|xss|ssti|ssrf|flask|express|html|dom|api)\b/.test(
      combinedText
    );

  const selected: SpecialistSelectionResult['selected'] = [
    {
      role: 'challenge_analyst',
      reason: 'Primary triage analyst always frames challenge goals and artifact inventory.',
    },
  ];
  const skipped: SpecialistSelectionResult['skipped'] = [];

  if (hasForensicsCue) {
    selected.push({
      role: 'digital_forensics_analyst',
      reason: `Selected due to ${
        taskCategory === 'digital_forensics' || taskCategory === 'steganography'
          ? `task category "${taskCategory}"`
          : 'forensics/media artifact indicators'
      }.`,
    });
  } else {
    skipped.push({
      role: 'digital_forensics_analyst',
      reason: 'Skipped: no forensics, packet capture, or media steganography indicators detected.',
    });
  }

  if (hasReverseCue) {
    selected.push({
      role: 'reverse_engineering_analyst',
      reason: `Selected due to ${
        taskCategory === 'reverse_engineering' || taskCategory === 'binary_exploitation'
          ? `task category "${taskCategory}"`
          : 'binary/disassembly artifact indicators'
      }.`,
    });
  } else {
    skipped.push({
      role: 'reverse_engineering_analyst',
      reason: 'Skipped: no binary, ELF, disassembly, or memory corruption indicators detected.',
    });
  }

  if (hasCryptoCue) {
    selected.push({
      role: 'cryptography_analyst',
      reason: `Selected due to ${
        taskCategory === 'cryptography' ? 'Cryptography category' : 'cipher/encoding indicators'
      }.`,
    });
  } else {
    skipped.push({
      role: 'cryptography_analyst',
      reason: 'Skipped: no cryptographic cipher, key, or mathematical encoding indicators detected.',
    });
  }

  if (hasWebCue) {
    selected.push({
      role: 'web_challenge_analyst',
      reason: `Selected due to ${
        taskCategory === 'web_exploitation' ? 'Web Exploitation category' : 'HTTP/web artifact indicators'
      }.`,
    });
  } else {
    skipped.push({
      role: 'web_challenge_analyst',
      reason: 'Skipped: no HTTP, cookie, JWT, or web application indicators detected.',
    });
  }

  selected.push({
    role: 'verification_analyst',
    reason: 'Independent verifier audits specialist claims, contradictions, and evidence provenance.',
  });

  return { selected, skipped };
}
