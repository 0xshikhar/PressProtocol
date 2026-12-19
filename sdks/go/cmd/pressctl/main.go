package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	pressprotocol "github.com/0xshikhar/PressProtocol/sdks/go"
)

const version = "1.0.8"

const defaultEndpoint = "https://api.pressprotocol.com"

type proofManifest struct {
	Version   string   `json:"version"`
	Protocol  string   `json:"protocol"`
	CID       string   `json:"cid"`
	Title     string   `json:"title"`
	Content   string   `json:"content"`
	Tags      []string `json:"tags"`
	Timestamp string   `json:"timestamp"`
	Publisher struct {
		PublicKey string `json:"publicKey"`
		Signature string `json:"signature"`
	} `json:"publisher"`
}

func resolveEndpoint(flagVal string) string {
	if strings.TrimSpace(flagVal) != "" {
		return strings.TrimRight(flagVal, "/")
	}
	if envVal := strings.TrimSpace(os.Getenv("PRESSPROTOCOL_ENDPOINT")); envVal != "" {
		return strings.TrimRight(envVal, "/")
	}
	return defaultEndpoint
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printUsage(stdout)
		return nil
	}

	cmd := args[0]
	rest := args[1:]

	switch cmd {
	case "version", "--version", "-v":
		fmt.Fprintf(stdout, "pressctl v%s\n", version)
		return nil
	case "keygen":
		return runKeygen(rest, stdout)
	case "publish":
		return runPublish(rest, stdout)
	case "verify":
		return runVerify(rest, stdout)
	case "resolve":
		return runResolve(rest, stdout)
	case "health":
		return runHealth(rest, stdout)
	case "node":
		return runNode(rest, stdout)
	default:
		printUsage(stderr)
		return fmt.Errorf("unknown command %q", cmd)
	}
}

func printUsage(w io.Writer) {
	fmt.Fprint(w, `pressctl - PressProtocol Go CLI

Usage:
  pressctl <command> [flags] [args]

Commands:
  publish <file.md>         Sign and publish an article (or export .pressproof.json with --local-only)
  verify <cid|proof.json>   Verify Ed25519 signature and CID integrity (offline proof or remote node)
  resolve <cid>             Resolve an article from a PressProtocol node
  health                    Probe gateway health (/api/v1/health)
  node status               Query sovereign node status (/api/node/status)
  keygen                    Generate a fresh RFC 8032 Ed25519 keypair
  version                   Print CLI version
`)
}

func runKeygen(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	kp, err := pressprotocol.GenerateKeypair()
	if err != nil {
		return err
	}

	if *jsonOut {
		return writeJSON(stdout, kp)
	}
	fmt.Fprintf(stdout, "PublicKey:  %s\nPrivateKey: %s\n", kp.PublicKey, kp.PrivateKey)
	return nil
}

func splitTags(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func runPublish(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("publish", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "PressProtocol node endpoint")
	apiKey := fs.String("api-key", os.Getenv("PRESSPROTOCOL_API_KEY"), "optional API key")
	privKey := fs.String("key", os.Getenv("PRESSPROTOCOL_PRIVATE_KEY"), "Ed25519 private key hex")
	titleFlag := fs.String("title", "", "article title")
	tagsFlag := fs.String("tags", "", "comma-separated tags")
	localOnly := fs.Bool("local-only", false, "write local .pressproof.json without network upload")
	outPath := fs.String("out", "", "output proof file path when --local-only is set")
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if fs.NArg() < 1 {
		return errors.New("usage: pressctl publish <file.md>")
	}
	filePath := fs.Arg(0)
	contentBytes, err := os.ReadFile(filePath)
	if err != nil {
		return err
	}
	content := string(contentBytes)
	title := strings.TrimSpace(*titleFlag)
	if title == "" {
		base := filepath.Base(filePath)
		title = strings.TrimSuffix(base, filepath.Ext(base))
	}
	tags := splitTags(*tagsFlag)
	ts := time.Now().UTC().Format(time.RFC3339)

	var pubKeyHex string
	var privKeyHex = strings.TrimSpace(*privKey)
	if privKeyHex == "" {
		kp, err := pressprotocol.GenerateKeypair()
		if err != nil {
			return err
		}
		pubKeyHex = kp.PublicKey
		privKeyHex = kp.PrivateKey
	} else {
		pubKeyHex, err = pressprotocol.PublicKeyFromPrivate(privKeyHex)
		if err != nil {
			return err
		}
	}

	article := pressprotocol.SignableArticle{
		Title:     title,
		Tags:      tags,
		Timestamp: ts,
		Content:   content,
	}
	sigHex, err := pressprotocol.SignArticleV2(article, privKeyHex)
	if err != nil {
		return err
	}
	cid := pressprotocol.CalculateDeterministicCIDv1(contentBytes)

	if *localOnly {
		var manifest proofManifest
		manifest.Version = "1.0.0"
		manifest.Protocol = "PressProtocol"
		manifest.CID = cid
		manifest.Title = title
		manifest.Content = content
		manifest.Tags = tags
		manifest.Timestamp = ts
		manifest.Publisher.PublicKey = pubKeyHex
		manifest.Publisher.Signature = sigHex

		proofTarget := *outPath
		if proofTarget == "" {
			proofTarget = strings.TrimSuffix(filePath, filepath.Ext(filePath)) + ".pressproof.json"
		}
		encoded, err := json.MarshalIndent(manifest, "", "  ")
		if err != nil {
			return err
		}
		if err := os.WriteFile(proofTarget, encoded, 0o600); err != nil {
			return err
		}
		if *jsonOut {
			return writeJSON(stdout, map[string]interface{}{
				"success":   true,
				"localOnly": true,
				"cid":       cid,
				"proofFile": proofTarget,
				"publicKey": pubKeyHex,
				"signature": sigHex,
			})
		}
		fmt.Fprintf(stdout, "Signed offline proof: %s (CID %s)\n", proofTarget, cid)
		return nil
	}

	client := pressprotocol.NewClient(resolveEndpoint(*endpoint), *apiKey)
	resp, err := client.PublishSigned(&pressprotocol.PublishSignedRequest{
		Title:     title,
		Content:   content,
		Tags:      tags,
		Timestamp: ts,
		PublicKey: pubKeyHex,
		Signature: sigHex,
	})
	if err != nil {
		return err
	}
	if *jsonOut {
		return writeJSON(stdout, resp)
	}
	fmt.Fprintf(stdout, "Published CID: %s\n", resp.CID)
	return nil
}

func runVerify(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "PressProtocol node endpoint")
	apiKey := fs.String("api-key", os.Getenv("PRESSPROTOCOL_API_KEY"), "optional API key")
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: pressctl verify <cid|proof.json>")
	}
	target := fs.Arg(0)

	if strings.HasSuffix(target, ".json") || fileExists(target) {
		raw, err := os.ReadFile(target)
		if err != nil {
			return err
		}
		var manifest proofManifest
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return fmt.Errorf("invalid proof JSON: %w", err)
		}
		computedCID := pressprotocol.CalculateDeterministicCIDv1([]byte(manifest.Content))
		cidMatches := manifest.CID == "" || manifest.CID == computedCID
		ver := pressprotocol.VerifyPublication(
			pressprotocol.SignableArticle{
				Title:     manifest.Title,
				Tags:      manifest.Tags,
				Timestamp: manifest.Timestamp,
				Content:   manifest.Content,
			},
			manifest.Publisher.PublicKey,
			manifest.Publisher.Signature,
			0,
		)
		valid := ver.IsValid && cidMatches
		if *jsonOut {
			_ = writeJSON(stdout, map[string]interface{}{
				"mode":        "local-proof",
				"cid":         manifest.CID,
				"computedCID": computedCID,
				"cidMatches":  cidMatches,
				"valid":       valid,
				"status":      ver.Status,
			})
		} else {
			fmt.Fprintf(stdout, "Verification status=%s valid=%v cidMatches=%v\n", ver.Status, valid, cidMatches)
		}
		if !valid {
			return fmt.Errorf("verification failed (status=%s cidMatches=%v)", ver.Status, cidMatches)
		}
		return nil
	}

	client := pressprotocol.NewClient(resolveEndpoint(*endpoint), *apiKey)
	resolved, err := client.Resolve(target)
	if err != nil {
		return err
	}

	computedCID := pressprotocol.CalculateDeterministicCIDv1([]byte(resolved.Content))
	cidMatches := resolved.CID == "" || resolved.CID == computedCID
	pubKey := resolved.Publisher.EffectivePublicKey()
	sigHex := resolved.Signature
	sigVersion := 0
	if resolved.Publisher != nil {
		if resolved.Publisher.Signature != "" {
			sigHex = resolved.Publisher.Signature
		}
		sigVersion = resolved.Publisher.SigVersion
	}

	ver := pressprotocol.VerifyPublication(
		pressprotocol.SignableArticle{
			Title:     resolved.Title,
			Tags:      resolved.Tags,
			Timestamp: resolved.Timestamp,
			Content:   resolved.Content,
		},
		pubKey,
		sigHex,
		sigVersion,
	)
	valid := ver.IsValid && cidMatches

	if *jsonOut {
		_ = writeJSON(stdout, map[string]interface{}{
			"mode":           "network",
			"cid":            resolved.CID,
			"computedCID":    computedCID,
			"cidMatches":     cidMatches,
			"valid":          valid,
			"status":         ver.Status,
			"signatureValid": ver.SignatureValid,
			"contentBound":   ver.ContentBound,
			"title":          resolved.Title,
			"publicKey":      pubKey,
		})
	} else {
		fmt.Fprintf(stdout, "Verification cid=%s status=%s valid=%v cidMatches=%v\n", resolved.CID, ver.Status, valid, cidMatches)
	}

	if !valid {
		return fmt.Errorf("verification failed (status=%s cidMatches=%v)", ver.Status, cidMatches)
	}
	return nil
}

func runResolve(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("resolve", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "PressProtocol node endpoint")
	apiKey := fs.String("api-key", os.Getenv("PRESSPROTOCOL_API_KEY"), "optional API key")
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: pressctl resolve <cid>")
	}
	client := pressprotocol.NewClient(resolveEndpoint(*endpoint), *apiKey)
	resp, err := client.Resolve(fs.Arg(0))
	if err != nil {
		return err
	}
	if *jsonOut {
		return writeJSON(stdout, resp)
	}
	fmt.Fprintf(stdout, "%s\n%s\n", resp.Title, resp.Content)
	return nil
}

func runHealth(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "PressProtocol node endpoint")
	apiKey := fs.String("api-key", os.Getenv("PRESSPROTOCOL_API_KEY"), "optional API key")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client := pressprotocol.NewClient(resolveEndpoint(*endpoint), *apiKey)
	res, err := client.Health()
	if err != nil {
		return err
	}
	return writeJSON(stdout, res)
}

func runNode(args []string, stdout io.Writer) error {
	if len(args) == 0 || args[0] != "status" {
		return errors.New("usage: pressctl node status [--endpoint URL]")
	}
	fs := flag.NewFlagSet("node status", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "PressProtocol node endpoint")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	base := resolveEndpoint(*endpoint)
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(base + "/api/node/status")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("node status failed (%d): %s", resp.StatusCode, string(body))
	}
	fmt.Fprintf(stdout, "%s\n", strings.TrimSpace(string(body)))
	return nil
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func writeJSON(w io.Writer, v interface{}) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}
