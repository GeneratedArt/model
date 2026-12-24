// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {GenArtFactory} from "../src/GenArtFactory.sol";
import {GenArtProject} from "../src/GenArtProject.sol";
import {RoyaltySplitter} from "../src/RoyaltySplitter.sol";

/// Compares the pinned contracts with vectors.json, which the TypeScript oracle computed without
/// calling any contract.
contract KnownAnswersTest is Test {
    string json;

    function setUp() public {
        json = vm.readFile("./vectors.json");
    }

    function _count(string memory path) internal view returns (uint256 n) {
        while (vm.keyExistsJson(json, string.concat(path, "[", vm.toString(n), "]"))) n++;
    }

    function _at(string memory path, uint256 i, string memory key) internal pure returns (string memory) {
        return string.concat(path, "[", vm.toString(i), "].", key);
    }

    function test_hashesAndLogs() public {
        uint256 n = _count(".hashes");
        assertGt(n, 0, "no vectors");
        for (uint256 i = 0; i < n; i++) {
            string memory cid = vm.parseJsonString(json, _at(".hashes", i, "bundleCid"));
            address artist = vm.parseJsonAddress(json, _at(".hashes", i, "artist"));
            address minter = vm.parseJsonAddress(json, _at(".hashes", i, "minter"));
            bytes32 expected = vm.parseJsonBytes32(json, _at(".hashes", i, "tokenHash"));
            vm.roll(vm.parseJsonUint(json, _at(".hashes", i, "deployBlock")));
            RoyaltySplitter splitter = new RoyaltySplitter(artist, address(this), address(this));
            GenArtProject project =
                new GenArtProject("N", "S", "slug", artist, address(splitter), 750, 1, 5, cid);
            assertEq(project.projectSeed(), vm.parseJsonBytes32(json, _at(".hashes", i, "projectSeed")));

            vm.prevrandao(vm.parseJsonUint(json, _at(".hashes", i, "prevrandao")));
            vm.deal(minter, 5);
            vm.recordLogs();
            vm.prank(minter);
            assertEq(project.mint{value: 5}(), 0);
            assertEq(project.tokenHashes(0), expected);

            Vm.Log[] memory logs = vm.getRecordedLogs();
            assertEq(logs.length, 2, "exactly Transfer then Minted");
            bytes32 who = bytes32(uint256(uint160(minter)));
            assertEq(logs[0].emitter, address(project));
            assertEq(logs[0].topics.length, 4);
            assertEq(logs[0].topics[0], vm.parseJsonBytes32(json, ".topics.Transfer"));
            assertEq(logs[0].topics[1], bytes32(0));
            assertEq(logs[0].topics[2], who);
            assertEq(logs[0].topics[3], bytes32(0));
            assertEq(logs[0].data.length, 0);
            assertEq(logs[1].topics.length, 3);
            assertEq(logs[1].topics[0], vm.parseJsonBytes32(json, ".topics.Minted"));
            assertEq(logs[1].topics[1], who);
            assertEq(logs[1].topics[2], bytes32(0));
            assertEq(logs[1].data, abi.encode(expected));
        }
    }

    function test_projectCreatedLog() public {
        GenArtFactory factory = new GenArtFactory(address(this), address(0xBEEF));
        vm.recordLogs();
        (address project,) = factory.createProject("N", "S", "synthetic", address(0xCAFE), 750, 1, 1, "cid");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(factory));
        assertEq(logs[0].topics[0], vm.parseJsonBytes32(json, ".topics.ProjectCreated"));
        assertEq(logs[0].topics[1], bytes32(uint256(uint160(project))));
        assertEq(logs[0].topics[2], bytes32(uint256(uint160(address(0xCAFE)))));
        assertEq(logs[0].data, abi.encode("synthetic"));
    }

    function test_splits() public {
        uint256 n = _count(".splits");
        assertGt(n, 0, "no vectors");
        for (uint256 i = 0; i < n; i++) {
            // Fresh payees per case, so balances are exact receipts.
            address artist = vm.addr(1000 + i);
            address platform = vm.addr(2000 + i);
            address gallery = vm.addr(3000 + i);
            RoyaltySplitter s = new RoyaltySplitter(artist, platform, address(this));
            if (vm.parseJsonBool(json, _at(".splits", i, "gallery"))) s.setExhibitedAt(gallery);
            uint256 balance = vm.parseJsonUint(json, _at(".splits", i, "balance"));
            vm.deal(address(s), balance);
            if (vm.parseJsonBool(json, _at(".splits", i, "reverts"))) {
                vm.expectRevert(RoyaltySplitter.NothingToRelease.selector);
                s.release();
                continue;
            }
            s.release();
            assertEq(artist.balance, vm.parseJsonUint(json, _at(".splits", i, "artist")), "artist");
            assertEq(gallery.balance, vm.parseJsonUint(json, _at(".splits", i, "galleryShare")), "gallery");
            assertEq(platform.balance, vm.parseJsonUint(json, _at(".splits", i, "platform")), "platform");
            assertEq(artist.balance + gallery.balance + platform.balance, balance, "conserved");
            assertEq(address(s).balance, 0, "nothing left");
        }
    }

    struct Trace {
        uint256[] kind;
        address[] sender;
        uint256[] amount;
        uint256[] prevrandao;
        address[] from;
        address[] to;
        string[] text;
        bytes32[] expected;
    }

    function test_traceMatchesReferenceModel() public {
        Trace memory t;
        t.kind = vm.parseJsonUintArray(json, ".trace.kind");
        t.sender = vm.parseJsonAddressArray(json, ".trace.sender");
        t.amount = vm.parseJsonUintArray(json, ".trace.amount");
        t.prevrandao = vm.parseJsonUintArray(json, ".trace.prevrandao");
        t.from = vm.parseJsonAddressArray(json, ".trace.from");
        t.to = vm.parseJsonAddressArray(json, ".trace.to");
        t.text = vm.parseJsonStringArray(json, ".trace.text");
        t.expected = vm.parseJsonBytes32Array(json, ".trace.expected");
        assertGt(t.kind.length, 0, "no operations");

        vm.roll(vm.parseJsonUint(json, ".trace.deployBlock"));
        address artist = vm.parseJsonAddress(json, ".trace.artist");
        RoyaltySplitter splitter = new RoyaltySplitter(artist, address(this), address(this));
        GenArtProject project = new GenArtProject(
            "N", "S", "slug", artist, address(splitter), 750,
            vm.parseJsonUint(json, ".trace.editionSize"),
            vm.parseJsonUint(json, ".trace.price"),
            vm.parseJsonString(json, ".trace.bundleCid")
        );

        for (uint256 i = 0; i < t.kind.length; i++) {
            bytes memory data;
            uint256 value;
            if (t.kind[i] == 0) {
                data = abi.encodeCall(project.mint, ());
                value = t.amount[i];
                vm.prevrandao(t.prevrandao[i]);
                vm.deal(t.sender[i], value);
            } else if (t.kind[i] == 1) {
                data = abi.encodeCall(project.transferFrom, (t.from[i], t.to[i], t.amount[i]));
            } else {
                data = abi.encodeCall(project.setMetadataCID, (t.text[i]));
            }
            vm.prank(t.sender[i]);
            (bool ok, bytes memory ret) = address(project).call{value: value}(data);
            string memory at = string.concat("operation ", vm.toString(i));
            assertEq(ok, t.expected[i] == bytes32(0), at);
            if (!ok) assertEq(bytes4(ret), bytes4(t.expected[i]), at);
        }

        uint256 minted = vm.parseJsonUint(json, ".trace.final.totalMinted");
        address[] memory owners = vm.parseJsonAddressArray(json, ".trace.final.owners");
        bytes32[] memory hashes = vm.parseJsonBytes32Array(json, ".trace.final.hashes");
        assertEq(project.totalMinted(), minted);
        assertEq(owners.length, minted);
        for (uint256 id = 0; id < minted; id++) {
            assertEq(project.ownerOf(id), owners[id]);
            assertEq(project.tokenHashes(id), hashes[id]);
        }
        address[] memory accounts = vm.parseJsonAddressArray(json, ".trace.final.accounts");
        uint256[] memory balances = vm.parseJsonUintArray(json, ".trace.final.balances");
        for (uint256 i = 0; i < accounts.length; i++) assertEq(project.balanceOf(accounts[i]), balances[i]);
        assertEq(address(splitter).balance, vm.parseJsonUint(json, ".trace.final.proceeds"));
        assertEq(project.metadataCID(), vm.parseJsonString(json, ".trace.final.metadataCid"));
    }
}
